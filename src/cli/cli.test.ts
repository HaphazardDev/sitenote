import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SiteNoteEvent } from "../core/index.js";
import { SqliteStore } from "../server/index.js";
import { openCommentSource, runCli } from "./index.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("SiteNote agent CLI", () => {
  it("lists, exports attachments safely, strips ANSI escapes, replies, and resolves by prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-cli-"));
    const dbPath = join(dir, "comments.db");
    const attDir = join(dir, "attachments");
    const store = new SqliteStore({ filePath: dbPath });
    const commentId = "12345678-aaaa-bbbb-cccc-1234567890ab";

    try {
      await store.create({
        id: commentId,
        pageUrl: "http://localhost:3000/checkout",
        pagePath: "/checkout",
        target: {
          mode: "element",
          selector: '[data-testid="pay-btn"]',
          tagName: "button",
          dataTestId: "pay-btn",
          textSnippet: "Complete Purchase",
          outerHtmlSnippet: '<button data-testid="pay-btn">Complete Purchase</button>',
          sourceHint: {
            component: "CheckoutActions",
            file: "src/components/CheckoutActions.tsx",
            line: 27,
            framework: "react",
          },
        },
        body: "Button \x1b[31moverflows\x1b[0m on 375px iPhone screen",
        status: "open",
        author: { kind: "guest", name: "Maya" },
        environment: {
          url: "http://localhost:3000/checkout",
          viewport: { width: 375, height: 812 },
          deviceType: "mobile",
          recentErrors: [
            {
              kind: "console.error",
              message: "Failed to load Stripe telemetry",
              timestamp: new Date().toISOString(),
            },
          ],
        },
        attachments: [
          {
            id: "att-1",
            kind: "image",
            mimeType: "image/png",
            dataUrl: TINY_PNG_DATA_URL,
            name: "iphone-overflow.png",
            width: 1,
            height: 1,
          },
        ],
        replies: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      store.close();

      // 1. Prompt output strips ANSI escape sequences and includes context
      const listOut: string[] = [];
      const listCode = await runCli(["list", "--db", dbPath, "--format", "prompt"], {
        stdout: (s) => listOut.push(s),
      });
      assert.equal(listCode, 0);
      const promptText = listOut.join("\n");
      assert.match(promptText, /pay-btn/);
      assert.match(promptText, /CheckoutActions/);
      assert.match(promptText, /Failed to load Stripe telemetry/);
      assert.match(promptText, /Button overflows on 375px iPhone screen/);
      assert.doesNotMatch(promptText, /\x1b\[/);

      // 2. Export image attachments to disk via `show --save-attachments` (uses sanitized ID prefix, exclusive write)
      const exportOut: string[] = [];
      const exportCode = await runCli(
        ["show", "12345678", "--db", dbPath, "--save-attachments", attDir],
        { stdout: (s) => exportOut.push(s) },
      );
      assert.equal(exportCode, 0);
      const savedFile = join(attDir, "12345678-aaa-1.png");
      assert.equal(existsSync(savedFile), true);
      assert.ok(readFileSync(savedFile).length > 20);

      // Re-exporting without --force fails safely instead of clobbering
      const overwriteErr: string[] = [];
      const overwriteCode = await runCli(
        ["show", "12345678", "--db", dbPath, "--save-attachments", attDir],
        { stderr: (s) => overwriteErr.push(s) },
      );
      assert.equal(overwriteCode, 1);

      // 3. Resolve with note using short prefix
      const resolveOut: string[] = [];
      const resolveCode = await runCli(
        [
          "resolve",
          "12345678",
          "--db",
          dbPath,
          "--author",
          "Coding Agent",
          "--note",
          "Added flex-wrap and full-width button on mobile",
        ],
        { stdout: (s) => resolveOut.push(s) },
      );
      assert.equal(resolveCode, 0);
      assert.match(resolveOut.join("\n"), /marked resolved/);

      // 4. Show JSON and verify status + reply persisted
      const showOut: string[] = [];
      const showCode = await runCli(["show", "12345678", "--db", dbPath, "--format", "json"], {
        stdout: (s) => showOut.push(s),
      });
      assert.equal(showCode, 0);
      const parsed = JSON.parse(showOut.join("\n")) as {
        status: string;
        replies: Array<{ body: string; author: { name?: string } }>;
      };
      assert.equal(parsed.status, "resolved");
      assert.equal(parsed.replies.length, 1);
      assert.equal(parsed.replies[0].author.name, "Coding Agent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M6, M10, M11: enforces explicit --db precedence over SITENOTE_ENDPOINT, rejects bad/conflicting flags, and avoids accidental DB creation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-cli-flags-"));
    const dbPath = join(dir, "local.db");
    const store = new SqliteStore({ filePath: dbPath });
    store.close();

    const prevEndpoint = process.env.SITENOTE_ENDPOINT;
    process.env.SITENOTE_ENDPOINT = "http://127.0.0.1:1/should-not-be-used";
    try {
      // Explicit --db overrides SITENOTE_ENDPOINT
      const out: string[] = [];
      const code = await runCli(["list", "--db", "local.db"], {
        cwd: dir,
        stdout: (s) => out.push(s),
      });
      assert.equal(code, 0);
      assert.match(out.join("\n"), /No matching comments/);

      // Conflicting --db and --json rejected
      const errBuf: string[] = [];
      const conflictCode = await runCli(["list", "--db", dbPath, "--json", join(dir, "x.json")], {
        stderr: (s) => errBuf.push(s),
      });
      assert.equal(conflictCode, 1);
      assert.match(errBuf.join("\n"), /Conflicting source flags/);

      // Unknown flag rejected
      const unknownErr: string[] = [];
      assert.equal(
        await runCli(["list", "--bogus-flag"], { stderr: (s) => unknownErr.push(s) }),
        1,
      );

      // Unknown command does NOT create .sitenote/comments.db
      const emptyDir = mkdtempSync(join(tmpdir(), "sitenote-empty-"));
      try {
        assert.equal(
          await runCli(["notacommand"], { cwd: emptyDir, stderr: () => undefined }),
          1,
        );
        assert.equal(existsSync(join(emptyDir, ".sitenote", "comments.db")), false);
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      if (prevEndpoint === undefined) delete process.env.SITENOTE_ENDPOINT;
      else process.env.SITENOTE_ENDPOINT = prevEndpoint;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M12: parses CRLF-framed SSE events in HttpEndpointSource.subscribe", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\r\n\r\n");
      res.write(
        `event: comment.created\r\ndata: ${JSON.stringify({
          type: "comment.created",
          timestamp: "2026-12-30T00:00:00.000Z",
          comment: {
            id: "crlf-1",
            pageUrl: "http://localhost/",
            pagePath: "/",
            target: { mode: "page" },
            body: "CRLF works!",
            status: "open",
            author: { kind: "anonymous" },
            replies: [],
            createdAt: "2026-12-30T00:00:00.000Z",
            updatedAt: "2026-12-30T00:00:00.000Z",
          },
        })}\r\n\r\n`,
      );
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const received: SiteNoteEvent[] = [];

    try {
      const source = openCommentSource({ endpoint: `http://127.0.0.1:${port}` });
      assert.ok(source.subscribe);
      await source.subscribe({}, (ev) => received.push(ev), new AbortController().signal);
      assert.equal(received.length, 1);
      assert.equal(received[0].type, "comment.created");
      if (received[0].type === "comment.created") {
        assert.equal(received[0].comment.body, "CRLF works!");
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
