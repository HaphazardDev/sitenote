import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import {
  type Comment,
  type CommentStatus,
  type SiteNoteEvent,
  formatAuthor,
  formatCommentForAgent,
  formatCommentListForAgent,
  sanitizeForTerminal,
} from "../core/index.js";
import {
  createConsoleLogHook,
  createHmacTokenAuthResolver,
  createOwnershipAuthorizer,
  createStaticTokenAuthResolver,
  createWebhookHook,
  JsonFileStore,
  SqliteStore,
  startSiteNoteServer,
} from "../server/index.js";
import { openCommentSource, type SourceOptions } from "./source.js";

export { openCommentSource, type CommentSource, type SourceOptions } from "./source.js";

const VALID_COMMANDS = new Set([
  "help",
  "list",
  "show",
  "reply",
  "resolve",
  "reopen",
  "watch",
  "serve",
]);

function parseStrictInt(raw: string, label: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${label} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return n;
}

function extensionForMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return "jpg";
}

function safeFilePrefix(commentId: string): string {
  const cleaned = commentId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
  return cleaned || "comment";
}

function saveCommentAttachments(comment: Comment, outDir: string, force = false): string[] {
  if (!comment.attachments || comment.attachments.length === 0) return [];
  const targetDir = resolve(outDir);
  mkdirSync(targetDir, { recursive: true });
  const saved: string[] = [];
  const prefix = safeFilePrefix(comment.id);

  comment.attachments.forEach((att, idx) => {
    const comma = att.dataUrl.indexOf(",");
    if (comma === -1) return;
    const base64 = att.dataUrl.slice(comma + 1);
    const ext = extensionForMime(att.mimeType);
    const filename = `${prefix}-${idx + 1}.${ext}`;
    const filePath = resolve(join(targetDir, filename));
    if (filePath !== targetDir && !filePath.startsWith(`${targetDir}${sep}`)) {
      throw new Error(`Refusing to write attachment outside target directory: ${filePath}`);
    }
    writeFileSync(filePath, Buffer.from(base64, "base64"), { flag: force ? "w" : "wx" });
    saved.push(filePath);
  });

  return saved;
}

function formatTable(comments: Comment[]): string {
  if (comments.length === 0) return "No matching comments.";
  const lines = comments.map((c) => {
    const id = sanitizeForTerminal(c.id).slice(0, 8);
    const status = c.status.toUpperCase().padEnd(8);
    const page = sanitizeForTerminal(c.pagePath);
    const target =
      c.target.mode === "element"
        ? `<${sanitizeForTerminal(c.target.tagName)}> ${sanitizeForTerminal(c.target.selector)}`
        : "page";
    const clippedTarget = target.length > 34 ? `${target.slice(0, 33)}…` : target;
    const clippedBody = sanitizeForTerminal(c.body).replace(/\s+/g, " ");
    const body = clippedBody.length > 64 ? `${clippedBody.slice(0, 63)}…` : clippedBody;
    return `${id}  ${status}  ${page.padEnd(16)}  ${clippedTarget.padEnd(34)}  ${formatAuthor(c.author)}  "${body}"`;
  });
  return [
    "ID        STATUS    PAGE              TARGET                              AUTHOR / COMMENT",
    "--------  --------  ----------------  ----------------------------------  ----------------",
    ...lines,
  ].join("\n");
}

function printHelp(out: (msg: string) => void): void {
  out(`sitenote — Inspect, watch, and resolve page/element comments (human & AI agent CLI)

Usage:
  sitenote list [options]                      List comments (default: open)
  sitenote show <id-prefix> [options]          Show full comment + DOM/element context
  sitenote reply <id-prefix> "<text>"          Reply to a comment
  sitenote resolve <id-prefix> [--note "..."]  Mark a comment resolved (optionally replying)
  sitenote reopen <id-prefix>                  Reopen a resolved comment
  sitenote watch [options]                     Stream new comments as they arrive (SSE or poll)
  sitenote serve [options]                     Start a local SiteNote server

Common Source Options (auto-discovers .sitenote/comments.db or comments.json if omitted):
  --db <path>               Read/write a local SQLite database directly
  --json <path>             Read/write a local JSON store file directly
  --endpoint <url>          Connect to a running SiteNote server (env: SITENOTE_ENDPOINT)
  --token <bearer>          Optional Bearer token for authenticated endpoints

List / Show / Watch Options:
  --status <open|resolved|all>   Filter by status (default: open for list/watch)
  --page <path>                  Filter by pagePath (e.g. /pricing)
  --limit <number>               Max results (1-500)
  --format <prompt|json|table>   Output format (default: table for list, prompt for show)
  --save-attachments <dir>       (show) Export image attachments to disk for agent inspection
  --force                        Overwrite existing files when exporting attachments
  --author <name>                Author label for replies/resolution (default: Agent)
  --interval <ms>                Poll interval for local file watch (default: 1000)
  --from-start                   (watch) Emit existing matching comments on startup

Serve Options:
  --port <number>                Server port (default: 4747)
  --host <address>               Host to bind (default: 127.0.0.1)
  --storage <sqlite|json>        Storage engine (default: sqlite)
  --data <path>                  Data file path
  --cors-origin <origin>         Allowed CORS origin(s), comma-separated (default: *)
  --cors-credentials             Allow credentialed CORS (requires explicit --cors-origin)
  --trust-proxy                  Trust X-Forwarded-For / X-Real-IP headers for rate limiting
  --max-body-bytes <bytes>       Max JSON request size (default: 600000)
  --webhook <url>                Optional webhook URL for comment events
  --hmac-secret <secret>         Verify HS256 signed Bearer tokens
  --require-auth                 Require valid Bearer token for writes
  --require-auth-for-reads       Require valid Bearer token for reads and SSE streams
  --enforce-ownership            Require comment ownership (or admin) to edit/delete
  --demo-tokens                  Enable built-in demo Bearer tokens
`);
}

function matchesStatusFilter(
  commentStatus: CommentStatus,
  filter: CommentStatus | "all",
): boolean {
  return filter === "all" || commentStatus === filter;
}

export async function runCli(
  argv: string[],
  io?: { stdout?: (s: string) => void; stderr?: (s: string) => void; cwd?: string },
): Promise<number> {
  const stdout = io?.stdout ?? ((s: string) => console.log(s));
  const stderr = io?.stderr ?? ((s: string) => console.error(s));

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        db: { type: "string" },
        json: { type: "string" },
        endpoint: { type: "string" },
        token: { type: "string" },
        status: { type: "string" },
        page: { type: "string" },
        limit: { type: "string" },
        format: { type: "string" },
        "save-attachments": { type: "string" },
        force: { type: "boolean", default: false },
        author: { type: "string" },
        note: { type: "string" },
        interval: { type: "string" },
        "from-start": { type: "boolean", default: false },
        port: { type: "string" },
        host: { type: "string" },
        storage: { type: "string" },
        data: { type: "string" },
        "cors-origin": { type: "string" },
        "cors-credentials": { type: "boolean", default: false },
        "trust-proxy": { type: "boolean", default: false },
        "max-body-bytes": { type: "string" },
        webhook: { type: "string" },
        "hmac-secret": { type: "string" },
        "require-auth": { type: "boolean", default: false },
        "require-auth-for-reads": { type: "boolean", default: false },
        "enforce-ownership": { type: "boolean", default: false },
        "demo-tokens": { type: "boolean", default: false },
      },
    });
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const positionals = [...parsed.positionals];
  const flags = parsed.values as Record<string, string | boolean | undefined>;
  const command = positionals.shift() ?? "help";

  if (flags.help || command === "help") {
    printHelp(stdout);
    return 0;
  }

  if (!VALID_COMMANDS.has(command)) {
    stderr(`Unknown command: "${command}". Run "sitenote --help" for usage.`);
    return 1;
  }

  const str = (key: string): string | undefined =>
    typeof flags[key] === "string" ? (flags[key] as string) : undefined;
  const bool = (key: string): boolean => Boolean(flags[key]);

  if (command === "serve") {
    try {
      const port = parseStrictInt(str("port") ?? process.env.PORT ?? "4747", "--port", 0, 65535);
      const host = str("host") ?? process.env.SITENOTE_HOST ?? "127.0.0.1";
      const storageType = (str("storage") ?? process.env.SITENOTE_STORAGE ?? "sqlite").toLowerCase();
      if (storageType !== "sqlite" && storageType !== "json") {
        throw new Error(`Invalid --storage "${storageType}". Expected "sqlite" or "json".`);
      }

      const defaultData =
        storageType === "json" ? ".sitenote/comments.json" : ".sitenote/comments.db";
      const dataPath = resolve(
        io?.cwd ?? process.cwd(),
        str("data") ?? process.env.SITENOTE_DATA_PATH ?? defaultData,
      );
      const store =
        storageType === "json"
          ? new JsonFileStore({ filePath: dataPath })
          : new SqliteStore({ filePath: dataPath });

      const hooks = [createConsoleLogHook()];
      const webhook = str("webhook") ?? process.env.SITENOTE_WEBHOOK_URL;
      if (webhook) hooks.push(createWebhookHook({ url: webhook }));

      const hmacSecret = str("hmac-secret") ?? process.env.SITENOTE_HMAC_SECRET;
      const authResolver = hmacSecret
        ? createHmacTokenAuthResolver(hmacSecret)
        : bool("demo-tokens")
          ? createStaticTokenAuthResolver({
              "demo-token-alice": { id: "usr_alice", name: "Alice Chen", email: "alice@example.com" },
              "demo-token-bob": { id: "usr_bob", name: "Bob Rivera", email: "bob@example.com" },
            })
          : undefined;

      const corsOriginRaw = str("cors-origin") ?? process.env.SITENOTE_CORS_ORIGIN ?? "*";
      const corsOrigin =
        corsOriginRaw === "*"
          ? "*"
          : corsOriginRaw.includes(",")
            ? corsOriginRaw.split(",").map((s) => s.trim()).filter(Boolean)
            : corsOriginRaw.trim();
      const maxBodyRaw = str("max-body-bytes") ?? process.env.SITENOTE_MAX_BODY_BYTES;
      const maxBodyBytes = maxBodyRaw
        ? parseStrictInt(maxBodyRaw, "--max-body-bytes", 1024, 10_000_000)
        : undefined;

      const running = await startSiteNoteServer({
        port,
        host,
        store,
        hooks,
        authResolver,
        ...(bool("enforce-ownership") ? { authorize: createOwnershipAuthorizer() } : {}),
        requireAuth: bool("require-auth"),
        requireAuthForReads: bool("require-auth-for-reads"),
        ...(maxBodyBytes ? { maxBodyBytes } : {}),
        rateLimit: { trustProxy: bool("trust-proxy") },
        cors: {
          origin: corsOrigin,
          allowCredentials: bool("cors-credentials"),
        },
      });

      stdout(`SiteNote server running at ${running.url}`);
      stdout(`Storage: ${store.name} (${dataPath})`);
      stdout(`Events:  ${running.url}/events (SSE)`);
      stdout("Press Ctrl+C to stop.");

      await new Promise<void>((resolveStop) => {
        const stop = async () => {
          await running.close();
          resolveStop();
        };
        process.once("SIGINT", () => void stop());
        process.once("SIGTERM", () => void stop());
      });
      return 0;
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  // Validate command arguments before opening any store
  if ((command === "show" || command === "resolve" || command === "reopen") && !positionals[0]) {
    stderr(`Usage: sitenote ${command} <id-prefix>`);
    return 1;
  }
  if (command === "reply" && (!positionals[0] || positionals.slice(1).join(" ").trim() === "")) {
    stderr('Usage: sitenote reply <id-prefix> "<message>"');
    return 1;
  }

  const statusRaw = str("status");
  if (
    statusRaw !== undefined &&
    statusRaw !== "open" &&
    statusRaw !== "resolved" &&
    statusRaw !== "all"
  ) {
    stderr(`Invalid --status "${statusRaw}". Expected "open", "resolved", or "all".`);
    return 1;
  }

  const formatRaw = str("format");
  if (
    formatRaw !== undefined &&
    formatRaw !== "table" &&
    formatRaw !== "json" &&
    formatRaw !== "prompt" &&
    formatRaw !== "markdown" &&
    formatRaw !== "md"
  ) {
    stderr(`Invalid --format "${formatRaw}". Expected "table", "json", or "prompt".`);
    return 1;
  }

  let limitNum: number | undefined;
  if (str("limit") !== undefined) {
    try {
      limitNum = parseStrictInt(str("limit")!, "--limit", 1, 500);
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  let intervalMs = 1000;
  if (str("interval") !== undefined) {
    try {
      intervalMs = parseStrictInt(str("interval")!, "--interval", 250, 60_000);
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  const sourceOpts: SourceOptions = {
    endpoint: str("endpoint"),
    db: str("db"),
    json: str("json"),
    token: str("token"),
    cwd: io?.cwd,
    requireExisting: true,
  };

  let source;
  try {
    source = openCommentSource(sourceOpts);
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }

  try {
    if (command === "list") {
      const statusFilter = (statusRaw ?? "open") as CommentStatus | "all";
      const pagePath = str("page");
      const format = formatRaw ?? "table";

      const comments = await source.list({
        status: statusFilter,
        ...(pagePath ? { pagePath } : {}),
        ...(limitNum !== undefined ? { limit: limitNum } : {}),
      });

      if (format === "json") {
        stdout(JSON.stringify(comments, null, 2));
      } else if (format === "prompt" || format === "markdown" || format === "md") {
        stdout(formatCommentListForAgent(comments));
      } else {
        stdout(formatTable(comments));
      }
      return 0;
    }

    if (command === "show") {
      const idPrefix = positionals[0];
      const comment = await source.getByIdOrPrefix(idPrefix);
      if (!comment) {
        stderr(`Comment not found: ${idPrefix}`);
        return 1;
      }
      const saveDir = str("save-attachments");
      const savedPaths = saveDir
        ? saveCommentAttachments(comment, resolve(io?.cwd ?? process.cwd(), saveDir), bool("force"))
        : [];

      const format = formatRaw ?? "prompt";
      if (format === "json") {
        stdout(
          JSON.stringify(
            savedPaths.length > 0 ? { ...comment, savedAttachmentPaths: savedPaths } : comment,
            null,
            2,
          ),
        );
      } else {
        stdout(formatCommentForAgent(comment));
        if (savedPaths.length > 0) {
          stdout("");
          stdout("**Saved Attachments:**");
          for (const p of savedPaths) {
            stdout(`- ${p}`);
          }
        }
      }
      return 0;
    }

    if (command === "reply") {
      const [idPrefix, ...rest] = positionals;
      const body = rest.join(" ").trim();
      const comment = await source.getByIdOrPrefix(idPrefix);
      if (!comment) {
        stderr(`Comment not found: ${idPrefix}`);
        return 1;
      }
      const updated = await source.reply(comment.id, body, str("author"));
      if (!updated) {
        stdout(`Replied to ${comment.id.slice(0, 8)}.`);
        return 0;
      }
      stdout(`Replied to ${updated.id.slice(0, 8)} (${updated.replies.length} total replies).`);
      return 0;
    }

    if (command === "resolve" || command === "reopen") {
      const idPrefix = positionals[0];
      const comment = await source.getByIdOrPrefix(idPrefix);
      if (!comment) {
        stderr(`Comment not found: ${idPrefix}`);
        return 1;
      }
      const note = str("note");
      const author = str("author");
      if (command === "resolve" && note) {
        await source.reply(comment.id, note, author);
      }
      const nextStatus = command === "resolve" ? "resolved" : "open";
      const updated = await source.updateStatus(comment.id, nextStatus, author);
      stdout(`Comment ${(updated?.id ?? comment.id).slice(0, 8)} marked ${updated?.status ?? nextStatus}.`);
      return 0;
    }

    if (command === "watch") {
      const statusFilter = (statusRaw ?? "open") as CommentStatus | "all";
      const format = formatRaw ?? "prompt";
      const pagePath = str("page");

      const emitEvent = (event: SiteNoteEvent) => {
        if (event.type !== "comment.deleted" && !matchesStatusFilter(event.comment.status, statusFilter)) {
          return;
        }
        if (format === "json") {
          stdout(JSON.stringify(event));
        } else if (event.type !== "comment.deleted") {
          stdout(formatCommentForAgent(event.comment));
          stdout("\n---\n");
        }
      };

      // Prefer live SSE with automatic reconnect when connected to an HTTP endpoint
      if (source.subscribe) {
        const abort = new AbortController();
        const stop = () => abort.abort();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);

        if (bool("from-start")) {
          const initial = await source.list({
            status: statusFilter,
            ...(pagePath ? { pagePath } : {}),
          });
          for (const c of initial.reverse()) {
            emitEvent({ type: "comment.created", timestamp: c.createdAt, comment: c });
          }
        }

        stderr(`Streaming live SSE events from ${source.description} (Ctrl+C to stop)...`);
        let retryMs = 1500;
        while (!abort.signal.aborted) {
          try {
            await source.subscribe(
              { ...(pagePath ? { pagePath } : {}) },
              (event) => {
                retryMs = 1500;
                emitEvent(event);
              },
              abort.signal,
            );
            if (!abort.signal.aborted) {
              stderr(`SSE stream closed by server; reconnecting in ${retryMs}ms...`);
            }
          } catch (err) {
            if (abort.signal.aborted) break;
            stderr(
              `SSE error (${err instanceof Error ? err.message : String(err)}); reconnecting in ${retryMs}ms...`,
            );
          }
          if (abort.signal.aborted) break;
          await new Promise<void>((r) => {
            const t = setTimeout(r, retryMs);
            t.unref?.();
            abort.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                r();
              },
              { once: true },
            );
          });
          retryMs = Math.min(30_000, retryMs * 2);
        }
        return 0;
      }

      // Bounded seen-ID cache for local SQLite/JSON polling
      const MAX_SEEN = 5000;
      const seen = new Set<string>();
      const rememberSeen = (id: string) => {
        seen.add(id);
        if (seen.size > MAX_SEEN) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      };

      if (!bool("from-start")) {
        const existing = await source.list({
          status: statusFilter,
          ...(pagePath ? { pagePath } : {}),
        });
        for (const c of existing) rememberSeen(c.id);
      }

      stderr(`Watching ${source.description} for new comments (Ctrl+C to stop)...`);

      await new Promise<void>((resolveWatch) => {
        const poll = async () => {
          try {
            const comments = await source.list({
              status: statusFilter,
              ...(pagePath ? { pagePath } : {}),
            });
            const fresh = comments.filter((c) => !seen.has(c.id)).reverse();
            for (const c of fresh) {
              rememberSeen(c.id);
              emitEvent({ type: "comment.created", timestamp: c.createdAt, comment: c });
            }
          } catch (err) {
            stderr(`Watch poll error: ${err instanceof Error ? err.message : String(err)}`);
          }
        };

        void poll();
        const timer = setInterval(() => void poll(), intervalMs);
        const stop = () => {
          clearInterval(timer);
          resolveWatch();
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }

    return 1;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    await source.close?.();
  }
}
