import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SqliteStore } from "../server/index.js";
import { runCli } from "./index.js";

describe("SiteNote agent CLI", () => {
  it("lists, shows prompt context, replies, and resolves comments by ID prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-cli-"));
    const dbPath = join(dir, "comments.db");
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
        },
        body: "Button overflows on 375px iPhone screen",
        status: "open",
        author: { kind: "guest", name: "Maya" },
        environment: {
          url: "http://localhost:3000/checkout",
          viewport: { width: 375, height: 812 },
          deviceType: "mobile",
        },
        replies: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      store.close();

      const listOut: string[] = [];
      const listCode = await runCli(["list", "--db", dbPath, "--format", "prompt"], {
        stdout: (s) => listOut.push(s),
      });
      assert.equal(listCode, 0);
      const promptText = listOut.join("\n");
      assert.match(promptText, /pay-btn/);
      assert.match(promptText, /375x812 \(mobile\)/);
      assert.match(promptText, /Button overflows on 375px iPhone screen/);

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
