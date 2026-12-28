import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Comment, CommentHook, CommentStore } from "../core/index.js";
import {
  createHmacTokenAuthResolver,
  createStaticTokenAuthResolver,
  signHmacToken,
} from "./auth.js";
import { createSiteNoteHandler } from "./handler.js";
import { startSiteNoteServer } from "./node-server.js";
import { JsonFileStore } from "./stores/json.js";
import { SqliteStore } from "./stores/sqlite.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function createStoreSuite(label: string, factory: (dir: string) => CommentStore) {
  describe(`SiteNote handler with ${label}`, () => {
    it("supports full CRUD, attachments, diagnostics, replies, filtering, optional auth, and hooks", async () => {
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
        // 1. Anonymous/guest element comment with attachment + console error diagnostics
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
                sourceHint: { component: "PricingCard", file: "src/PricingCard.tsx", line: 42, framework: "react" },
              },
              author: { name: "Sam" },
              environment: {
                url: "http://localhost:3000/pricing",
                viewport: { width: 390, height: 844 },
                deviceType: "mobile",
                recentErrors: [
                  {
                    kind: "console.error",
                    message: "TypeError: Cannot read properties of undefined",
                    timestamp: new Date().toISOString(),
                  },
                ],
              },
              attachments: [
                {
                  kind: "image",
                  mimeType: "image/png",
                  dataUrl: TINY_PNG_DATA_URL,
                  name: "mobile-bug.png",
                  width: 1,
                  height: 1,
                },
              ],
            }),
          }),
        );
        assert.equal(createRes.status, 201);
        const { comment } = (await createRes.json()) as { comment: Comment };
        assert.equal(comment.pagePath, "/pricing");
        assert.equal(comment.author.kind, "guest");
        assert.equal(comment.author.name, "Sam");
        assert.equal(comment.status, "open");
        assert.equal(comment.attachments?.length, 1);
        assert.equal(comment.environment?.recentErrors?.length, 1);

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

describe("Production hardening: HMAC auth, payload limits, rate limiting, and SSE", () => {
  it("verifies signed HMAC tokens and rejects tampered or expired ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-hmac-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const secret = "super-secret-signing-key";
    const handler = createSiteNoteHandler({
      store,
      authResolver: createHmacTokenAuthResolver(secret),
      requireAuth: true,
    });

    try {
      const validToken = signHmacToken(
        { id: "u42", name: "Grace Hopper", email: "grace@example.com" },
        secret,
        { ttlSeconds: 300 },
      );
      const okRes = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${validToken}` },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "HMAC verified comment",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(okRes.status, 201);
      const okBody = (await okRes.json()) as { comment: Comment };
      assert.equal(okBody.comment.author.kind, "authenticated");
      assert.equal(okBody.comment.author.name, "Grace Hopper");

      const expiredToken = signHmacToken({ id: "u42", exp: Math.floor(Date.now() / 1000) - 10 }, secret);
      const expRes = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${expiredToken}` },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "Expired",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(expRes.status, 401);

      const tamperedRes = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${validToken}x` },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "Tampered",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(tamperedRes.status, 401);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces maxBodyBytes (413) and write rate limits (429)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-limits-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const handler = createSiteNoteHandler({
      store,
      maxBodyBytes: 256,
      rateLimit: { windowMs: 60_000, maxWrites: 2 },
    });

    try {
      // Oversized payload -> 413
      const bigRes = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.1" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "x".repeat(400),
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(bigRes.status, 413);

      // Rate limit -> 2nd succeeds, 3rd returns 429 (1st was bigRes above which already counted)
      const ok2 = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.1" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "small ok",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(ok2.status, 201);

      const limited = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.1" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "too fast",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(limited.status, 429);
      assert.ok(limited.headers.get("retry-after"));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams live comment.created events over SSE on standalone Node HTTP server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-sse-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const running = await startSiteNoteServer({ store, port: 0, sseHeartbeatMs: 60_000 });

    const abort = new AbortController();
    try {
      const sseRes = await fetch(`${running.url}/events?pagePath=/live`, { signal: abort.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.ok(sseRes.body);

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();

      // Consume initial `: connected` chunk
      const first = await reader.read();
      assert.match(decoder.decode(first.value), /: connected/);

      // Trigger a POST comment on /live
      const postRes = await fetch(`${running.url}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageUrl: "http://localhost:3000/live",
          body: "Hello live stream!",
          target: { mode: "page" },
        }),
      });
      assert.equal(postRes.status, 201);

      const second = await reader.read();
      const eventChunk = decoder.decode(second.value);
      assert.match(eventChunk, /event: comment\.created/);
      assert.match(eventChunk, /Hello live stream!/);

      abort.abort();
      reader.releaseLock();
    } finally {
      abort.abort();
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
