#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConsoleLogHook,
  createSiteNoteHandler,
  createStaticTokenAuthResolver,
  JsonFileStore,
  SqliteStore,
  toNodeHandler,
} from "../../dist/server/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..");
const port = Number(process.env.PORT ?? 4747);
const host = process.env.HOST ?? "0.0.0.0";
const storageMode = (process.env.SITENOTE_STORAGE ?? "sqlite").toLowerCase();

const dataPath =
  storageMode === "json"
    ? resolve(repoRoot, ".sitenote/comments.json")
    : resolve(repoRoot, ".sitenote/comments.db");

const store =
  storageMode === "json"
    ? new JsonFileStore({ filePath: dataPath })
    : new SqliteStore({ filePath: dataPath });

const apiHandler = toNodeHandler(
  createSiteNoteHandler({
    store,
    basePath: "/api",
    hooks: [createConsoleLogHook()],
    authResolver: createStaticTokenAuthResolver({
      "demo-token-alice": { id: "usr_alice", name: "Alice Chen", email: "alice@example.com" },
      "demo-token-bob": { id: "usr_bob", name: "Bob Rivera", email: "bob@example.com" },
    }),
  }),
);

const widgetBundlePath = resolve(repoRoot, "dist/widget/sitenote.iife.js");
const demoHtmlPath = resolve(__dirname, "index.html");

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (url.pathname.startsWith("/api")) {
    void apiHandler(req, res);
    return;
  }

  if (url.pathname === "/widget/sitenote.iife.js") {
    if (!existsSync(widgetBundlePath)) {
      res.statusCode = 500;
      res.end("Widget bundle not built yet. Run `pnpm build` first.");
      return;
    }
    res.setHeader("content-type", "application/javascript; charset=utf-8");
    res.end(readFileSync(widgetBundlePath));
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(readFileSync(demoHtmlPath));
    return;
  }

  res.statusCode = 404;
  res.end("Not found");
});

server.listen(port, host, () => {
  console.log(`SiteNote demo running at http://localhost:${port}`);
  console.log(`  API endpoint: http://localhost:${port}/api`);
  console.log(`  Storage:      ${store.name} (${dataPath})`);
  console.log(`  Mobile tip:   Open http://<your-local-ip>:${port} on your phone`);
});
