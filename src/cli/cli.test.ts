import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SqliteStore } from "../server/index.js";
import { runCli } from "./index.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("SiteNote agent CLI", () => {
  it("lists, exports attachments, shows diagnostics/source hints, replies, and resolves by prefix", async () => {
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
        body: "Button overflows on 375px iPhone screen",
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

      // 1. Prompt output includes selector, sourceHint, console errors, and attachment hint
      const listOut: string[] = [];
      const listCode = await runCli(["list", "--db", dbPath, "--format", "prompt"], {
        stdout: (s) => listOut.push(s),
      });
      assert.equal(listCode, 0);
      const promptText = listOut.join("\n");
      assert.match(promptText, /pay-btn/);
      assert.match(promptText, /CheckoutActions/);
      assert.match(promptText, /Failed to load Stripe telemetry/);
      assert.match(promptText, /--save-attachments/);

      // 2. Export image attachments to disk via `show --save-attachments`
      const exportOut: string[] = [];
      const exportCode = await runCli(
        ["show", "12345678", "--db", dbPath, "--save-attachments", attDir],
        { stdout: (s) => exportOut.push(s) },
      );
      assert.equal(exportCode, 0);
      const savedFile = join(attDir, "12345678-1.png");
      assert.equal(existsSync(savedFile), true);
      assert.ok(readFileSync(savedFile).length > 20);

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
});
