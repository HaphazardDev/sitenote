#!/usr/bin/env node
import { resolve } from "node:path";
import type { AuthResolver, CommentHook, CommentStore } from "../core/index.js";
import { createHmacTokenAuthResolver, createStaticTokenAuthResolver } from "./auth.js";
import { createConsoleLogHook, createWebhookHook } from "./hooks.js";
import { startSiteNoteServer } from "./node-server.js";
import { JsonFileStore } from "./stores/json.js";
import { SqliteStore } from "./stores/sqlite.js";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      result[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        result[arg.slice(2)] = next;
        i += 1;
      } else {
        result[arg.slice(2)] = true;
      }
    }
  }
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
sitenote-server — Standalone SiteNote comment backend

Options:
  --port <number>           Port to listen on (default: 4747, env: PORT)
  --host <address>          Host to bind (default: 127.0.0.1, env: SITENOTE_HOST)
  --storage <sqlite|json>   Storage backend (default: sqlite, env: SITENOTE_STORAGE)
  --data <path>             Path to SQLite DB or JSON file
                            (default: .sitenote/comments.db or .sitenote/comments.json)
  --base-path <path>        API base path (default: /api)
  --cors-origin <origin>    Allowed CORS origin (default: *)
  --webhook <url>           Optional webhook URL for comment events
  --hmac-secret <secret>    Verify HS256 signed Bearer tokens (env: SITENOTE_HMAC_SECRET)
  --max-body-bytes <bytes>  Max JSON payload size (default: 600000)
  --require-auth            Require valid Bearer token for writes
  --demo-tokens             Enable built-in demo Bearer tokens (e.g. demo-token-alice)
  --quiet                   Disable request console logging
`);
    process.exit(0);
  }

  const port = Number(args.port ?? process.env.PORT ?? 4747);
  const host = String(args.host ?? process.env.SITENOTE_HOST ?? "127.0.0.1");
  const storageType = String(args.storage ?? process.env.SITENOTE_STORAGE ?? "sqlite").toLowerCase();
  const basePath = String(args["base-path"] ?? process.env.SITENOTE_BASE_PATH ?? "/api");
  const corsOrigin = String(args["cors-origin"] ?? process.env.SITENOTE_CORS_ORIGIN ?? "*");
  const webhookUrl =
    typeof args.webhook === "string" ? args.webhook : process.env.SITENOTE_WEBHOOK_URL;
  const hmacSecret =
    typeof args["hmac-secret"] === "string"
      ? args["hmac-secret"]
      : process.env.SITENOTE_HMAC_SECRET;
  const maxBodyBytes = args["max-body-bytes"]
    ? Number(args["max-body-bytes"])
    : process.env.SITENOTE_MAX_BODY_BYTES
      ? Number(process.env.SITENOTE_MAX_BODY_BYTES)
      : undefined;
  const requireAuth = Boolean(args["require-auth"] || process.env.SITENOTE_REQUIRE_AUTH === "true");

  const defaultDataFile =
    storageType === "json" ? ".sitenote/comments.json" : ".sitenote/comments.db";
  const dataPath = resolve(
    String(args.data ?? process.env.SITENOTE_DATA_PATH ?? defaultDataFile),
  );

  let store: CommentStore;
  if (storageType === "json") {
    store = new JsonFileStore({ filePath: dataPath });
  } else {
    store = new SqliteStore({ filePath: dataPath });
  }

  const hooks: CommentHook[] = [];
  if (!args.quiet) {
    hooks.push(createConsoleLogHook());
  }
  if (webhookUrl) {
    hooks.push(createWebhookHook({ url: webhookUrl }));
  }

  let authResolver: AuthResolver | undefined;
  const tokenEnv = process.env.SITENOTE_STATIC_TOKENS;
  if (hmacSecret) {
    authResolver = createHmacTokenAuthResolver(hmacSecret);
  } else if (tokenEnv) {
    const parsed = JSON.parse(tokenEnv) as Record<
      string,
      { id?: string; name?: string; email?: string }
    >;
    authResolver = createStaticTokenAuthResolver(parsed);
  } else if (args["demo-tokens"] || process.env.SITENOTE_DEMO_TOKENS === "true") {
    authResolver = createStaticTokenAuthResolver({
      "demo-token-alice": {
        id: "usr_alice",
        name: "Alice Chen",
        email: "alice@example.com",
      },
      "demo-token-bob": {
        id: "usr_bob",
        name: "Bob Rivera",
        email: "bob@example.com",
      },
    });
  }

  const running = await startSiteNoteServer({
    port,
    host,
    basePath,
    store,
    hooks,
    authResolver,
    requireAuth,
    ...(maxBodyBytes ? { maxBodyBytes } : {}),
    cors: {
      origin: corsOrigin,
      allowCredentials: corsOrigin !== "*",
    },
  });

  console.log(`SiteNote server listening at ${running.url}`);
  console.log(`  Storage: ${store.name} (${dataPath})`);
  console.log(`  Auth:    ${requireAuth ? "required" : "optional (anonymous/guest allowed)"}`);
  console.log(`  Events:  ${running.url}/events (SSE)`);
  if (webhookUrl) {
    console.log(`  Webhook: ${webhookUrl}`);
  }

  const shutdown = async () => {
    console.log("\nShutting down SiteNote server...");
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start SiteNote server:", err);
  process.exit(1);
});
