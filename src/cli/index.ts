import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type Comment,
  type CommentStatus,
  formatAuthor,
  formatCommentForAgent,
  formatCommentListForAgent,
} from "../core/index.js";
import {
  createConsoleLogHook,
  createHmacTokenAuthResolver,
  createStaticTokenAuthResolver,
  createWebhookHook,
  JsonFileStore,
  SqliteStore,
  startSiteNoteServer,
} from "../server/index.js";
import { openCommentSource, type SourceOptions } from "./source.js";

export { openCommentSource, type CommentSource, type SourceOptions } from "./source.js";

export interface ParsedCli {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseCliArgs(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("-")) {
          flags[token.slice(2)] = next;
          i += 1;
        } else {
          flags[token.slice(2)] = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }

  const command = positionals.shift() ?? "help";
  return { command, positionals, flags };
}

function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function extensionForMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return "jpg";
}

function saveCommentAttachments(comment: Comment, outDir: string): string[] {
  if (!comment.attachments || comment.attachments.length === 0) return [];
  const targetDir = resolve(outDir);
  mkdirSync(targetDir, { recursive: true });
  const saved: string[] = [];

  comment.attachments.forEach((att, idx) => {
    const comma = att.dataUrl.indexOf(",");
    if (comma === -1) return;
    const base64 = att.dataUrl.slice(comma + 1);
    const ext = extensionForMime(att.mimeType);
    const filename = `${comment.id.slice(0, 8)}-${idx + 1}.${ext}`;
    const filePath = join(targetDir, filename);
    writeFileSync(filePath, Buffer.from(base64, "base64"));
    saved.push(filePath);
  });

  return saved;
}

function formatTable(comments: Comment[]): string {
  if (comments.length === 0) return "No matching comments.";
  const lines = comments.map((c) => {
    const id = c.id.slice(0, 8);
    const status = c.status.toUpperCase().padEnd(8);
    const target =
      c.target.mode === "element"
        ? `<${c.target.tagName}> ${c.target.selector}`
        : "page";
    const clippedTarget = target.length > 34 ? `${target.slice(0, 33)}…` : target;
    const clippedBody = c.body.replace(/\s+/g, " ");
    const body = clippedBody.length > 64 ? `${clippedBody.slice(0, 63)}…` : clippedBody;
    return `${id}  ${status}  ${c.pagePath.padEnd(16)}  ${clippedTarget.padEnd(34)}  ${formatAuthor(c.author)}  "${body}"`;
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
  --limit <number>               Max results
  --format <prompt|json|table>   Output format (default: table for list, prompt for show)
  --save-attachments <dir>       (show) Export image attachments to disk for agent inspection
  --author <name>                Author label for replies/resolution (default: Agent)
  --interval <ms>                Poll interval for local file watch (default: 1000)

Serve Options:
  --port <number>                Server port (default: 4747)
  --storage <sqlite|json>        Storage engine (default: sqlite)
  --data <path>                  Data file path
  --webhook <url>                Optional webhook URL for comment events
  --hmac-secret <secret>         Verify HS256 signed Bearer tokens
  --demo-tokens                  Enable built-in demo Bearer tokens
`);
}

export async function runCli(
  argv: string[],
  io?: { stdout?: (s: string) => void; stderr?: (s: string) => void; cwd?: string },
): Promise<number> {
  const stdout = io?.stdout ?? ((s: string) => console.log(s));
  const stderr = io?.stderr ?? ((s: string) => console.error(s));
  const { command, positionals, flags } = parseCliArgs(argv);

  if (flags.help || command === "help") {
    printHelp(stdout);
    return 0;
  }

  if (command === "serve") {
    const port = Number(stringFlag(flags, "port") ?? process.env.PORT ?? 4747);
    const host = stringFlag(flags, "host") ?? "127.0.0.1";
    const storageType = (stringFlag(flags, "storage") ?? "sqlite").toLowerCase();
    const defaultData = storageType === "json" ? ".sitenote/comments.json" : ".sitenote/comments.db";
    const dataPath = resolve(io?.cwd ?? process.cwd(), stringFlag(flags, "data") ?? defaultData);
    const store =
      storageType === "json"
        ? new JsonFileStore({ filePath: dataPath })
        : new SqliteStore({ filePath: dataPath });

    const hooks = [createConsoleLogHook()];
    const webhook = stringFlag(flags, "webhook");
    if (webhook) hooks.push(createWebhookHook({ url: webhook }));

    const hmacSecret = stringFlag(flags, "hmac-secret") ?? process.env.SITENOTE_HMAC_SECRET;
    const authResolver = hmacSecret
      ? createHmacTokenAuthResolver(hmacSecret)
      : flags["demo-tokens"]
        ? createStaticTokenAuthResolver({
            "demo-token-alice": { id: "usr_alice", name: "Alice Chen", email: "alice@example.com" },
            "demo-token-bob": { id: "usr_bob", name: "Bob Rivera", email: "bob@example.com" },
          })
        : undefined;

    const running = await startSiteNoteServer({
      port,
      host,
      store,
      hooks,
      authResolver,
      requireAuth: Boolean(flags["require-auth"]),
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
  }

  const sourceOpts: SourceOptions = {
    endpoint: stringFlag(flags, "endpoint"),
    db: stringFlag(flags, "db"),
    json: stringFlag(flags, "json"),
    token: stringFlag(flags, "token"),
    cwd: io?.cwd,
  };
  const source = openCommentSource(sourceOpts);

  try {
    if (command === "list") {
      const statusFlag = (stringFlag(flags, "status") ?? "open") as CommentStatus | "all";
      const pagePath = stringFlag(flags, "page");
      const limitStr = stringFlag(flags, "limit");
      const format = stringFlag(flags, "format") ?? "table";

      const comments = await source.list({
        status: statusFlag,
        ...(pagePath ? { pagePath } : {}),
        ...(limitStr ? { limit: Number(limitStr) } : {}),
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
      if (!idPrefix) {
        stderr("Usage: sitenote show <id-prefix>");
        return 1;
      }
      const comment = await source.getByIdOrPrefix(idPrefix);
      if (!comment) {
        stderr(`Comment not found: ${idPrefix}`);
        return 1;
      }
      const saveDir = stringFlag(flags, "save-attachments");
      const savedPaths = saveDir ? saveCommentAttachments(comment, saveDir) : [];

      const format = stringFlag(flags, "format") ?? "prompt";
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
      if (!idPrefix || !body) {
        stderr('Usage: sitenote reply <id-prefix> "<message>"');
        return 1;
      }
      const comment = await source.getByIdOrPrefix(idPrefix);
      if (!comment) {
        stderr(`Comment not found: ${idPrefix}`);
        return 1;
      }
      const updated = await source.reply(comment.id, body, stringFlag(flags, "author"));
      if (!updated) {
        stderr(`Failed to reply to ${comment.id}`);
        return 1;
      }
      stdout(`Replied to ${updated.id.slice(0, 8)} (${updated.replies.length} total replies).`);
      return 0;
    }

    if (command === "resolve" || command === "reopen") {
      const idPrefix = positionals[0];
      if (!idPrefix) {
        stderr(`Usage: sitenote ${command} <id-prefix>`);
        return 1;
      }
      const comment = await source.getByIdOrPrefix(idPrefix);
      if (!comment) {
        stderr(`Comment not found: ${idPrefix}`);
        return 1;
      }
      const note = stringFlag(flags, "note");
      const author = stringFlag(flags, "author");
      if (command === "resolve" && note) {
        await source.reply(comment.id, note, author);
      }
      const nextStatus = command === "resolve" ? "resolved" : "open";
      const updated = await source.updateStatus(comment.id, nextStatus, author);
      if (!updated) {
        stderr(`Failed to update ${comment.id}`);
        return 1;
      }
      stdout(`Comment ${updated.id.slice(0, 8)} marked ${updated.status}.`);
      return 0;
    }

    if (command === "watch") {
      const intervalMs = Math.max(250, Number(stringFlag(flags, "interval") ?? 1000));
      const format = stringFlag(flags, "format") ?? "prompt";
      const pagePath = stringFlag(flags, "page");

      const emitComment = (c: Comment) => {
        if (format === "json") {
          stdout(JSON.stringify(c));
        } else {
          stdout(formatCommentForAgent(c));
          stdout("\n---\n");
        }
      };

      // Prefer live SSE when connected to an HTTP endpoint
      if (source.subscribe) {
        const abort = new AbortController();
        const stop = () => abort.abort();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        stderr(`Streaming live SSE events from ${source.description} (Ctrl+C to stop)...`);
        try {
          await source.subscribe(
            { ...(pagePath ? { pagePath } : {}) },
            (event) => {
              if (event.type === "comment.created") {
                emitComment(event.comment);
              } else if (format === "json") {
                stdout(JSON.stringify(event));
              }
            },
            abort.signal,
          );
        } catch (err) {
          if (!abort.signal.aborted) {
            stderr(`SSE stream ended: ${err instanceof Error ? err.message : String(err)}`);
            return 1;
          }
        }
        return 0;
      }

      const seen = new Set<string>();
      if (!flags["from-start"]) {
        const existing = await source.list({
          status: "open",
          ...(pagePath ? { pagePath } : {}),
        });
        for (const c of existing) seen.add(c.id);
      }

      stderr(`Watching ${source.description} for new comments (Ctrl+C to stop)...`);

      await new Promise<void>((resolveWatch) => {
        const poll = async () => {
          try {
            const comments = await source.list({
              status: "open",
              ...(pagePath ? { pagePath } : {}),
            });
            const fresh = comments.filter((c) => !seen.has(c.id)).reverse();
            for (const c of fresh) {
              seen.add(c.id);
              emitComment(c);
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

    stderr(`Unknown command: "${command}". Run "sitenote --help" for usage.`);
    return 1;
  } finally {
    await source.close?.();
  }
}
