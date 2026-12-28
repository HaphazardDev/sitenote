import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Comment, CommentHook, CommentStore } from "../core/index.js";
import { createStaticTokenAuthResolver } from "./auth.js";
import { createSiteNoteHandler } from "./handler.js";
import { startSiteNoteServer } from "./node-server.js";
import { JsonFileStore } from "./stores/json.js";
import { SqliteStore } from "./stores/sqlite.js";

function createStoreSuite(label: string, factory: (dir: string) => CommentStore) {
  describe(`SiteNote handler with ${label}`, () => {
    it("supports full CRUD, replies, filtering, optional auth, and hooks", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sitenote-test-"));
      const store = factory(dir);
      const events: string[] = [];
      const hook: CommentHook = {
        name: "test-hook",
        onCommentCreated: (c) => {
          events.push(`created:${c.id}`);
        },
        onCommentUpdated: (c) => {
          events.push(`updated:${c.status}`);
        },
        onReplyAdded: (_c, r) => {
          events.push(`reply:${r.body}`);
        },
      };

      const handler = createSiteNoteHandler({
        store,
        authResolver: createStaticTokenAuthResolver({
          "secret-token": { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
        }),
        hooks: [hook],
      });

      try {
        // 1. Anonymous/guest element comment
        const createRes = await handler(
          new Request("http://localhost/api/comments", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              pageUrl: "http://localhost:3000/pricing",
              body: "Button contrast looks low on mobile",
              target: {
                mode: "element",
                selector: '[data-testid="upgrade-btn"]',
                tagName: "button",
                dataTestId: "upgrade-btn",
                textSnippet: "Upgrade Now",
              },
              author: { name: "Sam" },
            }),
          }),
        );
        assert.equal(createRes.status, 201);
        const { comment } = (await createRes.json()) as { comment: Comment };
        assert.equal(comment.pagePath, "/pricing");
        assert.equal(comment.author.kind, "guest");
        assert.equal(comment.author.name, "Sam");
        assert.equal(comment.status, "open");

        // 2. Authenticated page comment (verified author overrides client-supplied author)
        const authRes = await handler(
          new Request("http://localhost/api/comments", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer secret-token",
            },
            body: JSON.stringify({
              pageUrl: "http://localhost:3000/settings",
              body: "Add dark mode toggle here",
              target: { mode: "page" },
              author: { name: "Spoofed Name" },
            }),
          }),
        );
        assert.equal(authRes.status, 201);
        const { comment: authComment } = (await authRes.json()) as { comment: Comment };
        assert.equal(authComment.author.kind, "authenticated");
        assert.equal(authComment.author.name, "Ada Lovelace");

        // 3. Filter by pagePath
        const listRes = await handler(
          new Request("http://localhost/api/comments?pagePath=/pricing"),
        );
        assert.equal(listRes.status, 200);
        const { comments } = (await listRes.json()) as { comments: Comment[] };
        assert.equal(comments.length, 1);
        assert.equal(comments[0].id, comment.id);

        // 4. Add reply
        const replyRes = await handler(
          new Request(`http://localhost/api/comments/${comment.id}/replies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body: "Fixed contrast to WCAG AA", author: { name: "Agent" } }),
          }),
        );
        assert.equal(replyRes.status, 201);
        const replyData = (await replyRes.json()) as { comment: Comment };
        assert.equal(replyData.comment.replies.length, 1);

        // 5. Resolve comment
        const patchRes = await handler(
          new Request(`http://localhost/api/comments/${comment.id}`, {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer secret-token",
            },
            body: JSON.stringify({ status: "resolved" }),
          }),
        );
        assert.equal(patchRes.status, 200);
        const patched = (await patchRes.json()) as { comment: Comment };
        assert.equal(patched.comment.status, "resolved");
        assert.equal(patched.comment.resolvedBy?.name, "Ada Lovelace");

        // 6. Verify hooks ran
        assert.ok(events.includes(`created:${comment.id}`));
        assert.ok(events.includes("reply:Fixed contrast to WCAG AA"));
        assert.ok(events.includes("updated:resolved"));

        // 7. Invalid token returns 401
        const badAuthRes = await handler(
          new Request("http://localhost/api/comments", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer wrong-token",
            },
            body: JSON.stringify({
              pageUrl: "http://localhost:3000/",
              body: "Should fail",
              target: { mode: "page" },
            }),
          }),
        );
        assert.equal(badAuthRes.status, 401);
      } finally {
        await store.close?.();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

createStoreSuite("SqliteStore", (dir) => new SqliteStore({ filePath: join(dir, "comments.db") }));
createStoreSuite("JsonFileStore", (dir) => new JsonFileStore({ filePath: join(dir, "comments.json") }));

describe("Standalone Node HTTP server", () => {
  it("boots, serves /health, and accepts requests over HTTP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-http-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const running = await startSiteNoteServer({ store, port: 0 });
    try {
      const health = await fetch(`${running.url}/health`);
      assert.equal(health.status, 200);
      const data = (await health.json()) as { ok: boolean; storage: string };
      assert.equal(data.ok, true);
      assert.equal(data.storage, "sqlite");
    } finally {
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
