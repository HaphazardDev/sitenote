import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Comment, CommentHook, CommentStore } from "../core/index.js";
import {
  createHmacTokenAuthResolver,
  createOwnershipAuthorizer,
  createStaticTokenAuthResolver,
  createTrustedHeaderAuthResolver,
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
                sourceHint: {
                  component: "PricingCard",
                  file: "src/PricingCard.tsx",
                  line: 42,
                  framework: "react",
                },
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

        const listRes = await handler(
          new Request("http://localhost/api/comments?pagePath=/pricing"),
        );
        assert.equal(listRes.status, 200);
        const { comments } = (await listRes.json()) as { comments: Comment[] };
        assert.equal(comments.length, 1);
        assert.equal(comments[0].id, comment.id);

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

        assert.ok(events.includes(`created:${comment.id}`));
        assert.ok(events.includes("reply:Fixed contrast to WCAG AA"));
        assert.ok(events.includes("updated:resolved"));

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

describe("Storage concurrency regressions (H2, H3)", () => {
  it("SqliteStore preserves concurrent replies and keeps status consistent across simultaneous resolve + reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-sqlite-conc-"));
    const dbPath = join(dir, "comments.db");
    const store = new SqliteStore({ filePath: dbPath });
    const now = new Date().toISOString();

    try {
      await store.create({
        id: "c-concurrent",
        pageUrl: "http://localhost/",
        pagePath: "/",
        target: { mode: "page" },
        body: "Initial comment",
        status: "open",
        author: { kind: "anonymous" },
        replies: [],
        createdAt: now,
        updatedAt: now,
      });

      await Promise.all([
        store.addReply("c-concurrent", {
          id: "r1",
          body: "Reply 1",
          author: { kind: "guest", name: "A" },
          createdAt: now,
        }),
        store.addReply("c-concurrent", {
          id: "r2",
          body: "Reply 2",
          author: { kind: "guest", name: "B" },
          createdAt: now,
        }),
        store.update("c-concurrent", { status: "resolved" }),
      ]);

      const fetched = await store.get("c-concurrent");
      assert.ok(fetched);
      assert.equal(fetched.replies.length, 2);
      assert.equal(fetched.status, "resolved");

      const resolvedList = await store.list({ status: "resolved" });
      assert.equal(resolvedList.length, 1);
      assert.equal(resolvedList[0].status, "resolved");
      assert.equal(resolvedList[0].replies.length, 2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("JsonFileStore serializes concurrent writes across independent store instances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-json-conc-"));
    const filePath = join(dir, "comments.json");
    const storeA = new JsonFileStore({ filePath });
    const storeB = new JsonFileStore({ filePath });
    const now = new Date().toISOString();

    try {
      await storeA.create({
        id: "c-json",
        pageUrl: "http://localhost/",
        pagePath: "/",
        target: { mode: "page" },
        body: "Initial",
        status: "open",
        author: { kind: "anonymous" },
        replies: [],
        createdAt: now,
        updatedAt: now,
      });

      await Promise.all([
        storeA.addReply("c-json", {
          id: "ra",
          body: "From server",
          author: { kind: "guest", name: "Server" },
          createdAt: now,
        }),
        storeB.addReply("c-json", {
          id: "rb",
          body: "From CLI",
          author: { kind: "guest", name: "CLI" },
          createdAt: now,
        }),
        storeB.update("c-json", { status: "resolved" }),
      ]);

      const finalComment = await storeA.get("c-json");
      assert.ok(finalComment);
      assert.equal(finalComment.replies.length, 2);
      assert.equal(finalComment.status, "resolved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Security, auth, CORS, validation, hooks, and SSE regressions", () => {
  it("H1: static token resolver rejects inherited Object.prototype properties", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-proto-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const handler = createSiteNoteHandler({
      store,
      authResolver: createStaticTokenAuthResolver({
        "real-token": { id: "u1", name: "Alice" },
      }),
      requireAuth: true,
    });

    try {
      for (const bad of ["toString", "constructor", "valueOf", "__proto__"]) {
        const res = await handler(
          new Request("http://localhost/api/comments", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${bad}` },
            body: JSON.stringify({
              pageUrl: "http://localhost/",
              body: "bypass attempt",
              target: { mode: "page" },
            }),
          }),
        );
        assert.equal(res.status, 401, `Expected 401 for inherited property token "${bad}"`);
      }

      // Trusted header resolver rejects display-name-only headers (M1)
      const headerAuth = createTrustedHeaderAuthResolver();
      const nameOnly = await headerAuth(
        new Request("http://localhost/api/comments", {
          headers: { "x-user-name": "Spoofed" },
        }),
      );
      assert.equal(nameOnly.authenticated, false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H6 & H8: rejects wildcard credentialed CORS, enforces JSON Content-Type (415), ownership (403), and read-auth mutation redaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-sec-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });

    try {
      assert.throws(() =>
        createSiteNoteHandler({
          store,
          cors: { origin: "*", allowCredentials: true },
        }),
      );

      const handler = createSiteNoteHandler({
        store,
        authResolver: createStaticTokenAuthResolver({
          "tok-alice": { id: "u_alice", name: "Alice" },
          "tok-bob": { id: "u_bob", name: "Bob" },
          "tok-admin": { id: "u_admin", name: "Admin" },
        }),
        authorize: createOwnershipAuthorizer({ adminIds: ["u_admin"] }),
        requireAuthForReads: true,
        cors: { origin: ["https://app.example.com"], allowCredentials: true },
      });

      // Non-JSON Content-Type -> 415
      const badCt = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "text/plain", authorization: "Bearer tok-alice" },
          body: JSON.stringify({ pageUrl: "http://localhost/", body: "hi", target: { mode: "page" } }),
        }),
      );
      assert.equal(badCt.status, 415);

      // Untrusted origin receives Vary: Origin and NO Access-Control-Allow-Origin
      const badOrigin = await handler(
        new Request("http://localhost/api/health", {
          headers: { origin: "https://evil.example" },
        }),
      );
      assert.equal(badOrigin.headers.get("access-control-allow-origin"), null);
      assert.equal(badOrigin.headers.get("vary"), "Origin");

      // Anonymous create when requireAuthForReads: true returns redacted receipt, not full comment
      const anonCreate = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "Anonymous submission",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(anonCreate.status, 201);
      const anonBody = (await anonCreate.json()) as Record<string, unknown>;
      assert.ok(typeof anonBody.id === "string");
      assert.equal("comment" in anonBody, false);

      // Alice creates a comment; Bob cannot edit/delete it (403); Alice or Admin can
      const aliceCreate = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer tok-alice" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "Alice's note",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(aliceCreate.status, 201);
      const { comment: aliceComment } = (await aliceCreate.json()) as { comment: Comment };

      const bobEdit = await handler(
        new Request(`http://localhost/api/comments/${aliceComment.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", authorization: "Bearer tok-bob" },
          body: JSON.stringify({ body: "Hijacked" }),
        }),
      );
      assert.equal(bobEdit.status, 403);

      const bobDelete = await handler(
        new Request(`http://localhost/api/comments/${aliceComment.id}`, {
          method: "DELETE",
          headers: { authorization: "Bearer tok-bob" },
        }),
      );
      assert.equal(bobDelete.status, 403);

      const adminDelete = await handler(
        new Request(`http://localhost/api/comments/${aliceComment.id}`, {
          method: "DELETE",
          headers: { authorization: "Bearer tok-admin" },
        }),
      );
      assert.equal(adminDelete.status, 204);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M5, M13, L5: rejects fake PNG magic bytes, isolates sync hook throws, and validates query/URI params", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-val-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const throwingHook: CommentHook = {
      name: "sync-boom",
      onCommentCreated() {
        throw new Error("synchronous hook crash");
      },
    };
    const handler = createSiteNoteHandler({ store, hooks: [throwingHook] });

    try {
      // Fake PNG (valid base64 of "not-a-png", wrong magic bytes) -> 400
      const fakePng = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "bad attachment",
            target: { mode: "page" },
            attachments: [
              {
                kind: "image",
                mimeType: "image/png",
                dataUrl: `data:image/png;base64,${Buffer.from("not a real png").toString("base64")}`,
              },
            ],
          }),
        }),
      );
      assert.equal(fakePng.status, 400);

      // Sync hook throw still returns 201 and persists cleanly
      const okRes = await handler(
        new Request("http://localhost/api/comments", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            pageUrl: "http://localhost/",
            body: "Persists despite sync hook throw",
            target: { mode: "page" },
          }),
        }),
      );
      assert.equal(okRes.status, 201);

      // Invalid status & fractional limit & malformed URI encoding -> 400
      assert.equal(
        (await handler(new Request("http://localhost/api/comments?status=bogus"))).status,
        400,
      );
      assert.equal(
        (await handler(new Request("http://localhost/api/comments?limit=1.5"))).status,
        400,
      );
      assert.equal(
        (await handler(new Request("http://localhost/api/comments/%E0%A4%A"))).status,
        400,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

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

      const expiredToken = signHmacToken(
        { id: "u42", exp: Math.floor(Date.now() / 1000) - 10 },
        secret,
      );
      assert.equal(
        (
          await handler(
            new Request("http://localhost/api/comments", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${expiredToken}`,
              },
              body: JSON.stringify({
                pageUrl: "http://localhost/",
                body: "Expired",
                target: { mode: "page" },
              }),
            }),
          )
        ).status,
        401,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("H4, M1, M2: enforces chunked payload limits on Node HTTP, ignores spoofed forwarding headers, and filters SSE deletions by pagePath", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sitenote-http-hard-"));
    const store = new SqliteStore({ filePath: join(dir, "comments.db") });
    const running = await startSiteNoteServer({
      store,
      port: 0,
      maxBodyBytes: 512,
      rateLimit: { windowMs: 60_000, maxWrites: 10, trustProxy: false },
      sseHeartbeatMs: 60_000,
    });

    const abort = new AbortController();
    try {
      // 1. Chunked oversized request -> 413 without crashing server
      const chunkedStatus = await new Promise<number>((resolveStatus, reject) => {
        const req = httpRequest(
          `${running.url}/comments`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on("error", (err) => {
          // Peer reset after sending 413 is acceptable if status wasn't delivered first
          if ((err as NodeJS.ErrnoException).code === "EPIPE") resolveStatus(413);
          else reject(err);
        });
        req.write('{"pageUrl":"http://localhost/","target":{"mode":"page"},"body":"');
        req.write("a".repeat(2000));
        req.end('"}');
      });
      assert.equal(chunkedStatus, 413);

      // Server remains healthy afterward
      const health = await fetch(`${running.url}/health`);
      assert.equal(health.status, 200);

      // 2. SSE subscriber on /page-a receives /page-a creation, NOT /page-b deletion
      const sseRes = await fetch(`${running.url}/events?pagePath=/page-a`, {
        signal: abort.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.body);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();

      const first = await reader.read();
      assert.match(decoder.decode(first.value), /: connected/);

      // Create & delete a comment on /page-b (should NOT appear on /page-a stream)
      const bCreate = await fetch(`${running.url}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageUrl: "http://localhost:3000/page-b",
          body: "On page B",
          target: { mode: "page" },
        }),
      });
      const { comment: bComment } = (await bCreate.json()) as { comment: Comment };
      await fetch(`${running.url}/comments/${bComment.id}`, { method: "DELETE" });

      // Create a comment on /page-a (SHOULD be the next SSE event received)
      const aCreate = await fetch(`${running.url}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageUrl: "http://localhost:3000/page-a",
          body: "On page A",
          target: { mode: "page" },
        }),
      });
      assert.equal(aCreate.status, 201);

      const second = await reader.read();
      const text = decoder.decode(second.value);
      assert.match(text, /event: comment\.created/);
      assert.match(text, /On page A/);
      assert.doesNotMatch(text, /comment\.deleted/);

      abort.abort();
      reader.releaseLock();
    } finally {
      abort.abort();
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
