#!/usr/bin/env node
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createConsoleLogHook,
  createSiteNoteHandler,
  createStaticTokenAuthResolver,
  JsonFileStore,
  SqliteStore,
  toNodeHandler,
} from "../../dist/server/index.js";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const port = Number(process.env.PORT ?? 4747);
// Default to loopback; set HOST=0.0.0.0 explicitly when testing from a phone on your LAN
const host = process.env.HOST ?? "127.0.0.1";
const storageMode = (process.env.SITENOTE_STORAGE ?? "sqlite").toLowerCase();

const dataPath =
  storageMode === "json"
    ? resolve(repoRoot, ".sitenote/demo.json")
    : resolve(repoRoot, ".sitenote/demo.db");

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
const demoHtmlPath = resolve(import.meta.dirname, "index.html");

const server = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url ?? "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    res.statusCode = 400;
    res.end("Malformed URL");
    return;
  }

  if (url.pathname.startsWith("/api")) {
    apiHandler(req, res).catch((err) => {
      console.error("[sitenote:demo] Unhandled API error:", err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end("Internal server error");
      } else {
        res.destroy();
      }
    });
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
  console.log(`SiteNote demo running at http://${host === "0.0.0.0" ? "localhost" : host}:${port}`);
  console.log(`  API endpoint: http://localhost:${port}/api`);
  console.log(`  Storage:      ${store.name} (${dataPath})`);
  if (host === "127.0.0.1") {
    console.log(`  Mobile tip:   Run HOST=0.0.0.0 pnpm dev:demo to test from a phone on your LAN`);
  }
});
