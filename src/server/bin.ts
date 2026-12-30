#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AuthResolver, CommentHook, CommentStore } from "../core/index.js";
import {
  createHmacTokenAuthResolver,
  createOwnershipAuthorizer,
  createStaticTokenAuthResolver,
} from "./auth.js";
import { createConsoleLogHook, createWebhookHook } from "./hooks.js";
import { startSiteNoteServer } from "./node-server.js";
import { JsonFileStore } from "./stores/json.js";
import { SqliteStore } from "./stores/sqlite.js";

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

function parseEnvBool(val: string | undefined): boolean {
  return val === "true" || val === "1";
}

function printHelp(): void {
  console.log(`
sitenote-server — Standalone SiteNote comment backend

Options:
  --port <number>             Port to listen on (default: 4747, env: PORT)
  --host <address>            Host to bind (default: 127.0.0.1, env: SITENOTE_HOST)
  --storage <sqlite|json>     Storage backend (default: sqlite, env: SITENOTE_STORAGE)
  --data <path>               Path to SQLite DB or JSON file
                              (default: .sitenote/comments.db or .sitenote/comments.json)
  --base-path <path>          API base path (default: /api)
  --cors-origin <origin>      Allowed CORS origin(s), comma-separated (default: *)
  --cors-credentials          Allow credentialed CORS requests (requires explicit --cors-origin)
  --trust-proxy               Trust X-Forwarded-For / X-Real-IP headers for rate limiting
  --webhook <url>             Optional webhook URL for comment events
  --hmac-secret <secret>      Verify HS256 signed Bearer tokens (env: SITENOTE_HMAC_SECRET)
  --max-body-bytes <bytes>    Max JSON payload size (default: 600000)
  --require-auth              Require valid Bearer token for writes
  --require-auth-for-reads    Require valid Bearer token for reads and SSE streams
  --enforce-ownership         Require comment ownership (or admin) to edit/delete
  --demo-tokens               Enable built-in demo Bearer tokens (e.g. demo-token-alice)
  --quiet                     Disable request console logging
  -h, --help                  Show this help message
`);
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    allowPositionals: false,
    options: {
      help: { type: "boolean", short: "h", default: false },
      port: { type: "string" },
      host: { type: "string" },
      storage: { type: "string" },
      data: { type: "string" },
      "base-path": { type: "string" },
      "cors-origin": { type: "string" },
      "cors-credentials": { type: "boolean", default: false },
      "trust-proxy": { type: "boolean", default: false },
      webhook: { type: "string" },
      "hmac-secret": { type: "string" },
      "max-body-bytes": { type: "string" },
      "require-auth": { type: "boolean", default: false },
      "require-auth-for-reads": { type: "boolean", default: false },
      "enforce-ownership": { type: "boolean", default: false },
      "demo-tokens": { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const portRaw = values.port ?? process.env.PORT ?? "4747";
  const port = parseStrictInt(portRaw, "--port", 0, 65535);
  const host = values.host ?? process.env.SITENOTE_HOST ?? "127.0.0.1";
  const storageType = (values.storage ?? process.env.SITENOTE_STORAGE ?? "sqlite").toLowerCase();
  if (storageType !== "sqlite" && storageType !== "json") {
    throw new Error(`Invalid --storage "${storageType}". Expected "sqlite" or "json".`);
  }

  const basePath = values["base-path"] ?? process.env.SITENOTE_BASE_PATH ?? "/api";
  const corsOriginRaw = values["cors-origin"] ?? process.env.SITENOTE_CORS_ORIGIN ?? "*";
  const corsOrigin =
    corsOriginRaw === "*"
      ? "*"
      : corsOriginRaw.includes(",")
        ? corsOriginRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : corsOriginRaw.trim();
  const corsCredentials =
    values["cors-credentials"] || parseEnvBool(process.env.SITENOTE_CORS_CREDENTIALS);
  const trustProxy = values["trust-proxy"] || parseEnvBool(process.env.SITENOTE_TRUST_PROXY);
  const webhookUrl = values.webhook ?? process.env.SITENOTE_WEBHOOK_URL;
  const hmacSecret = values["hmac-secret"] ?? process.env.SITENOTE_HMAC_SECRET;
  const maxBodyRaw = values["max-body-bytes"] ?? process.env.SITENOTE_MAX_BODY_BYTES;
  const maxBodyBytes = maxBodyRaw
    ? parseStrictInt(maxBodyRaw, "--max-body-bytes", 1024, 10_000_000)
    : undefined;
  const requireAuth = values["require-auth"] || parseEnvBool(process.env.SITENOTE_REQUIRE_AUTH);
  const requireAuthForReads =
    values["require-auth-for-reads"] || parseEnvBool(process.env.SITENOTE_REQUIRE_AUTH_FOR_READS);
  const enforceOwnership =
    values["enforce-ownership"] || parseEnvBool(process.env.SITENOTE_ENFORCE_OWNERSHIP);

  const defaultDataFile =
    storageType === "json" ? ".sitenote/comments.json" : ".sitenote/comments.db";
  const dataPath = resolve(values.data ?? process.env.SITENOTE_DATA_PATH ?? defaultDataFile);

  let store: CommentStore;
  if (storageType === "json") {
    store = new JsonFileStore({ filePath: dataPath });
  } else {
    store = new SqliteStore({ filePath: dataPath });
  }

  const hooks: CommentHook[] = [];
  if (!values.quiet) {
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
  } else if (values["demo-tokens"] || parseEnvBool(process.env.SITENOTE_DEMO_TOKENS)) {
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
    ...(enforceOwnership ? { authorize: createOwnershipAuthorizer() } : {}),
    requireAuth,
    requireAuthForReads,
    ...(maxBodyBytes ? { maxBodyBytes } : {}),
    rateLimit: { trustProxy },
    cors: {
      origin: corsOrigin,
      allowCredentials: corsCredentials,
    },
  });

  console.log(`SiteNote server listening at ${running.url}`);
  console.log(`  Storage: ${store.name} (${dataPath})`);
  console.log(
    `  Auth:    writes=${requireAuth ? "required" : "optional"}, reads=${requireAuthForReads ? "required" : "open"}`,
  );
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
  console.error("Failed to start SiteNote server:", err instanceof Error ? err.message : err);
  process.exit(1);
});
