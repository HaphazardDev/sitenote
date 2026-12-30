import { randomUUID } from "node:crypto";
import {
  type Authorizer,
  type AuthorizationAction,
  type AuthResolver,
  type Comment,
  type CommentAuthor,
  type CommentHook,
  type CommentReply,
  type CommentStore,
  type SiteNoteEvent,
  normalizeGuestAuthor,
  normalizePagePath,
  SiteNoteAuthError,
  SiteNoteForbiddenError,
  SiteNotePayloadTooLargeError,
  SiteNoteRateLimitError,
  SiteNoteServiceUnavailableError,
  SiteNoteUnsupportedMediaTypeError,
  SiteNoteValidationError,
  validateCreateCommentInput,
  validateCreateReplyInput,
  validateListCommentsFilter,
  validateUpdateCommentInput,
} from "../core/index.js";

export interface CorsOptions {
  /** Allowed origin(s). Must be an explicit origin, list, or predicate when `allowCredentials` is true. */
  origin?: string | string[] | ((origin: string) => boolean);
  allowCredentials?: boolean;
  allowHeaders?: string[];
}

export interface RateLimitOptions {
  /** Sliding window duration in ms (default: 60_000). */
  windowMs?: number;
  /** Maximum write requests per client key per window (default: 120). */
  maxWrites?: number;
  /** Trust `x-forwarded-for` / `x-real-ip` headers from a reverse proxy (default: false). */
  trustProxy?: boolean;
  /** Hard upper bound on tracked client keys (default: 5000). */
  maxKeys?: number;
  /** Custom client identifier extractor. */
  keyGenerator?: (request: Request) => string;
}

export interface SiteNoteHandlerOptions {
  store: CommentStore;
  /** Optional prefix stripped from incoming request pathnames (default: "/api"). */
  basePath?: string;
  /** Optional pluggable auth resolver. When omitted, all requests are treated as guest/anonymous. */
  authResolver?: AuthResolver;
  /** Optional authorization callback controlling per-action and per-comment permissions. */
  authorize?: Authorizer;
  /** Require verified authentication for write operations (default: false). */
  requireAuth?: boolean;
  /** Require verified authentication for read operations too (default: false). */
  requireAuthForReads?: boolean;
  /** Extensible hooks notified on comment mutations. */
  hooks?: CommentHook[];
  /** Timeout in ms per lifecycle hook invocation (default: 5000). */
  hookTimeoutMs?: number;
  /** CORS configuration (enabled by default for easy cross-origin widget embedding). */
  cors?: CorsOptions | false;
  /** Max JSON body size in bytes for write requests (default: 600_000 ~600 KB). */
  maxBodyBytes?: number;
  /** Sliding-window rate limit for write requests (set `false` to disable). */
  rateLimit?: RateLimitOptions | false;
  /** Heartbeat interval in ms for SSE connections (default: 25_000). */
  sseHeartbeatMs?: number;
  /** Maximum concurrent SSE subscribers (default: 200). */
  maxSseClients?: number;
}

export const DEFAULT_MAX_BODY_BYTES = 600_000;
const DEFAULT_ALLOW_HEADERS = ["Content-Type", "Authorization", "X-Requested-With"];

// Unforgeable per-Request peer IP registry populated by trusted runtime adapters (e.g. toNodeHandler)
const requestPeerAddresses = new WeakMap<Request, string>();

export function registerRequestPeerAddress(request: Request, peerAddress: string): void {
  if (peerAddress) {
    requestPeerAddresses.set(request, peerAddress);
  }
}

export function getRequestPeerAddress(request: Request): string | undefined {
  return requestPeerAddresses.get(request);
}

interface SseSubscriber {
  pagePath?: string;
  sendChunk: (chunk: string) => boolean;
  close: () => void;
}

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxWrites: number;
  private readonly maxKeys: number;
  private readonly keyGen: (req: Request) => string;
  private opsSinceSweep = 0;

  constructor(opts: RateLimitOptions) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.maxWrites = opts.maxWrites ?? 120;
    this.maxKeys = Math.max(100, opts.maxKeys ?? 5000);
    const trustProxy = Boolean(opts.trustProxy);
    this.keyGen =
      opts.keyGenerator ??
      ((req) => {
        if (trustProxy) {
          const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
          if (forwarded) return forwarded;
          const realIp = req.headers.get("x-real-ip")?.trim();
          if (realIp) return realIp;
        }
        return getRequestPeerAddress(req) ?? "local";
      });
  }

  private sweep(cutoff: number): void {
    for (const [k, list] of this.hits.entries()) {
      const fresh = list.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        this.hits.delete(k);
      } else {
        this.hits.set(k, fresh);
      }
    }
    // Enforce hard upper bound by evicting oldest keys (Map preserves insertion order)
    while (this.hits.size >= this.maxKeys) {
      const oldestKey = this.hits.keys().next().value;
      if (oldestKey === undefined) break;
      this.hits.delete(oldestKey);
    }
  }

  check(request: Request): void {
    const key = this.keyGen(request);
    const now = Date.now();
    const cutoff = now - this.windowMs;

    this.opsSinceSweep += 1;
    if (this.opsSinceSweep >= 256 || this.hits.size >= this.maxKeys) {
      this.opsSinceSweep = 0;
      this.sweep(cutoff);
    }

    const timestamps = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= this.maxWrites) {
      const oldest = timestamps[0] ?? now;
      const retryAfter = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      throw new SiteNoteRateLimitError(
        `Rate limit exceeded. Try again in ${retryAfter}s.`,
        retryAfter,
      );
    }
    timestamps.push(now);
    // Re-insert so active keys move to the tail (LRU order)
    this.hits.delete(key);
    this.hits.set(key, timestamps);
  }
}

function validateCorsOptions(cors: CorsOptions | false | undefined): void {
  if (!cors) return;
  if (cors.allowCredentials && (cors.origin === undefined || cors.origin === "*")) {
    throw new Error(
      "SiteNote CORS misconfiguration: allowCredentials: true requires an explicit origin allowlist (string, string[], or predicate), not '*'.",
    );
  }
}

function buildCorsHeaders(request: Request, cors: CorsOptions | false | undefined): Headers {
  const headers = new Headers();
  if (cors === false) return headers;

  const opts: CorsOptions = cors ?? {};
  const reqOrigin = request.headers.get("origin");
  const allowCredentials = opts.allowCredentials ?? false;

  let allowOrigin: string | null = "*";
  let isDynamic = false;

  if (opts.origin === undefined || opts.origin === "*") {
    allowOrigin = "*";
  } else if (typeof opts.origin === "string") {
    isDynamic = true;
    allowOrigin = reqOrigin === opts.origin ? opts.origin : null;
  } else if (Array.isArray(opts.origin)) {
    isDynamic = true;
    allowOrigin = reqOrigin && opts.origin.includes(reqOrigin) ? reqOrigin : null;
  } else if (typeof opts.origin === "function") {
    isDynamic = true;
    allowOrigin = reqOrigin && opts.origin(reqOrigin) ? reqOrigin : null;
  }

  if (isDynamic) {
    headers.set("vary", "Origin");
  }
  if (allowOrigin) {
    headers.set("access-control-allow-origin", allowOrigin);
    if (allowCredentials) {
      headers.set("access-control-allow-credentials", "true");
    }
  }
  headers.set("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    (opts.allowHeaders ?? DEFAULT_ALLOW_HEADERS).join(", "),
  );
  headers.set("access-control-max-age", "86400");
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Headers,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(corsHeaders);
  headers.set("content-type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function stripBasePath(pathname: string, basePath: string): string | null {
  const normalizedBase = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
  if (!normalizedBase) return pathname;
  if (pathname === normalizedBase) return "/";
  if (pathname.startsWith(`${normalizedBase}/`)) {
    return pathname.slice(normalizedBase.length);
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Hook timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function runHooks(
  hooks: CommentHook[] | undefined,
  timeoutMs: number,
  fn: (hook: CommentHook) => Promise<void> | void,
): Promise<void> {
  if (!hooks?.length) return;
  const results = await Promise.allSettled(
    hooks.map((hook) =>
      withTimeout(
        Promise.resolve().then(() => fn(hook)),
        timeoutMs,
      ),
    ),
  );
  for (const r of results) {
    if (r.status === "rejected") {
      console.warn("[sitenote] Hook error:", r.reason);
    }
  }
}

function assertJsonContentType(request: Request): void {
  const contentType = request.headers.get("content-type") ?? "";
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    throw new SiteNoteUnsupportedMediaTypeError(
      "Content-Type header must be application/json",
    );
  }
}

async function parseJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  assertJsonContentType(request);

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SiteNotePayloadTooLargeError(`Request body exceeds limit of ${maxBytes} bytes`);
    }
  }

  let text: string;
  if (request.body) {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    const parts: string[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel("Payload too large").catch(() => undefined);
          throw new SiteNotePayloadTooLargeError(
            `Request body exceeds limit of ${maxBytes} bytes`,
          );
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
      text = parts.join("");
    } catch (err) {
      if (err instanceof SiteNotePayloadTooLargeError) throw err;
      throw new SiteNoteValidationError("Failed to read request body");
    } finally {
      reader.releaseLock();
    }
  } else {
    try {
      text = await request.text();
    } catch {
      throw new SiteNoteValidationError("Failed to read request body");
    }
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new SiteNotePayloadTooLargeError(`Request body exceeds limit of ${maxBytes} bytes`);
    }
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new SiteNoteValidationError("Invalid JSON request body");
  }
}

/**
 * Framework-agnostic Web Fetch API handler implementing the SiteNote backend specification,
 * including live Server-Sent Events (`GET /events`), pluggable auth/authorization,
 * bounded streaming body reads, and rate limiting.
 */
export function createSiteNoteHandler(
  options: SiteNoteHandlerOptions,
): (request: Request) => Promise<Response> {
  validateCorsOptions(options.cors);

  const basePath = options.basePath ?? "/api";
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const heartbeatMs = options.sseHeartbeatMs ?? 25_000;
  const maxSseClients = Math.max(1, options.maxSseClients ?? 200);
  const hookTimeoutMs = options.hookTimeoutMs ?? 5_000;
  const limiter =
    options.rateLimit === false ? null : new SlidingWindowRateLimiter(options.rateLimit ?? {});
  const subscribers = new Set<SseSubscriber>();
  let sharedHeartbeat: ReturnType<typeof setInterval> | null = null;

  const ensureHeartbeat = () => {
    if (sharedHeartbeat !== null || subscribers.size === 0) return;
    sharedHeartbeat = setInterval(() => {
      const ping = `: ping ${Date.now()}\n\n`;
      for (const sub of Array.from(subscribers)) {
        if (!sub.sendChunk(ping)) {
          subscribers.delete(sub);
          sub.close();
        }
      }
      if (subscribers.size === 0 && sharedHeartbeat !== null) {
        clearInterval(sharedHeartbeat);
        sharedHeartbeat = null;
      }
    }, heartbeatMs);
    sharedHeartbeat.unref?.();
  };

  const removeSubscriber = (sub: SseSubscriber) => {
    subscribers.delete(sub);
    if (subscribers.size === 0 && sharedHeartbeat !== null) {
      clearInterval(sharedHeartbeat);
      sharedHeartbeat = null;
    }
  };

  const broadcast = (event: SiteNoteEvent) => {
    const eventPagePath =
      event.type === "comment.deleted" ? event.pagePath : event.comment.pagePath;
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const sub of Array.from(subscribers)) {
      if (sub.pagePath && (!eventPagePath || sub.pagePath !== eventPagePath)) {
        continue;
      }
      if (!sub.sendChunk(payload)) {
        removeSubscriber(sub);
        sub.close();
      }
    }
  };

  const resolveAuthState = async (request: Request) => {
    const auth = options.authResolver
      ? await options.authResolver(request)
      : { authenticated: false };
    if (auth.authenticated && auth.author) {
      return {
        authenticated: true as const,
        author: { ...auth.author, kind: "authenticated" as const },
      };
    }
    return { authenticated: false as const, author: undefined };
  };

  const checkAuthorize = async (
    action: AuthorizationAction,
    request: Request,
    authState: { authenticated: boolean; author?: CommentAuthor },
    comment?: Comment,
  ): Promise<void> => {
    if (!options.authorize) return;
    const allowed = await options.authorize({
      action,
      authenticated: authState.authenticated,
      author: authState.author,
      comment,
      request,
    });
    if (!allowed) {
      throw new SiteNoteForbiddenError(`Not authorized to ${action} comment`);
    }
  };

  const resolveWriteAuthor = (
    authState: { authenticated: boolean; author?: CommentAuthor },
    clientAuthor: Partial<CommentAuthor> | undefined,
  ): CommentAuthor => {
    if (authState.authenticated && authState.author) {
      return authState.author;
    }
    if (options.requireAuth) {
      throw new SiteNoteAuthError("Authentication required");
    }
    return normalizeGuestAuthor(clientAuthor);
  };

  return async (request: Request): Promise<Response> => {
    const corsHeaders = buildCorsHeaders(request, options.cors);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const routePath = stripBasePath(url.pathname, basePath);
    if (routePath === null) {
      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    }

    try {
      // GET /health
      if (request.method === "GET" && routePath === "/health") {
        return jsonResponse(
          {
            ok: true,
            storage: options.store.name,
            version: "0.1.0",
            authRequired: Boolean(options.requireAuth),
            readAuthRequired: Boolean(options.requireAuthForReads),
            liveEvents: true,
          },
          200,
          corsHeaders,
        );
      }

      // GET /events (Server-Sent Events for live browser & agent streaming)
      if (request.method === "GET" && routePath === "/events") {
        const authState = await resolveAuthState(request);
        if (options.requireAuthForReads && !authState.authenticated) {
          throw new SiteNoteAuthError("Authentication required");
        }
        await checkAuthorize("read", request, authState);

        if (subscribers.size >= maxSseClients) {
          throw new SiteNoteServiceUnavailableError("Too many active event stream connections");
        }

        const pagePathParam = url.searchParams.get("pagePath") ?? undefined;
        const filterPagePath = pagePathParam
          ? normalizePagePath(pagePathParam, pagePathParam)
          : undefined;

        const encoder = new TextEncoder();
        let subscriber: SseSubscriber | null = null;
        let closed = false;

        const stream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              if (request.signal?.aborted) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  // Ignore
                }
                return;
              }

              let stalledCount = 0;
              const closeStream = () => {
                if (closed) return;
                closed = true;
                if (subscriber) {
                  removeSubscriber(subscriber);
                  subscriber = null;
                }
                try {
                  controller.close();
                } catch {
                  // Already closed
                }
              };

              const sendChunk = (chunk: string): boolean => {
                if (closed) return false;
                // Backpressure protection: drop persistently slow consumers instead of buffering unbounded memory
                if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                  stalledCount += 1;
                  if (stalledCount >= 3) {
                    return false;
                  }
                } else {
                  stalledCount = 0;
                }
                try {
                  controller.enqueue(encoder.encode(chunk));
                  return true;
                } catch {
                  return false;
                }
              };

              subscriber = {
                pagePath: filterPagePath,
                sendChunk,
                close: closeStream,
              };
              subscribers.add(subscriber);
              ensureHeartbeat();

              sendChunk(`: connected\n\n`);
              request.signal?.addEventListener("abort", closeStream, { once: true });
            },
            cancel() {
              closed = true;
              if (subscriber) {
                removeSubscriber(subscriber);
                subscriber = null;
              }
            },
          },
          new ByteLengthQueuingStrategy({ highWaterMark: 128 * 1024 }),
        );

        const headers = new Headers(corsHeaders);
        headers.set("content-type", "text/event-stream; charset=utf-8");
        headers.set("cache-control", "no-cache, no-transform");
        headers.set("connection", "keep-alive");
        headers.set("x-accel-buffering", "no");
        return new Response(stream, { status: 200, headers });
      }

      // GET /comments
      if (request.method === "GET" && routePath === "/comments") {
        const authState = await resolveAuthState(request);
        if (options.requireAuthForReads && !authState.authenticated) {
          throw new SiteNoteAuthError("Authentication required");
        }
        await checkAuthorize("read", request, authState);

        const filter = validateListCommentsFilter(url.searchParams, 100);
        const comments = await options.store.list(filter);
        return jsonResponse({ comments }, 200, corsHeaders);
      }

      // Apply write rate limiting for mutating requests
      if (
        limiter &&
        (request.method === "POST" || request.method === "PATCH" || request.method === "DELETE")
      ) {
        limiter.check(request);
      }

      // POST /comments
      if (request.method === "POST" && routePath === "/comments") {
        const authState = await resolveAuthState(request);
        const raw = await parseJsonBody(request, maxBodyBytes);
        const input = validateCreateCommentInput(raw);
        const author = resolveWriteAuthor(authState, input.author);
        await checkAuthorize("create", request, authState);

        const now = new Date().toISOString();
        const comment: Comment = {
          id: randomUUID(),
          pageUrl: input.pageUrl,
          pagePath: input.pagePath ?? normalizePagePath(input.pageUrl),
          ...(input.pageTitle ? { pageTitle: input.pageTitle } : {}),
          target: input.target,
          body: input.body,
          status: "open",
          author,
          ...(input.environment ? { environment: input.environment } : {}),
          ...(input.attachments?.length
            ? {
                attachments: input.attachments.map((a) => ({
                  ...a,
                  id: a.id || randomUUID(),
                })),
              }
            : {}),
          replies: [],
          ...(input.metadata ? { metadata: input.metadata } : {}),
          createdAt: now,
          updatedAt: now,
        };

        const created = await options.store.create(comment);
        broadcast({ type: "comment.created", timestamp: now, comment: created });
        await runHooks(options.hooks, hookTimeoutMs, (h) => h.onCommentCreated?.(created));

        if (options.requireAuthForReads && !authState.authenticated) {
          return jsonResponse({ id: created.id, status: created.status }, 201, corsHeaders);
        }
        return jsonResponse({ comment: created }, 201, corsHeaders);
      }

      // Match /comments/:id and /comments/:id/replies
      const commentMatch = /^\/comments\/([^/]+)(\/replies)?$/.exec(routePath);
      if (commentMatch) {
        let id: string;
        try {
          id = decodeURIComponent(commentMatch[1]);
        } catch {
          throw new SiteNoteValidationError("Malformed comment ID encoding");
        }
        const isReplies = Boolean(commentMatch[2]);

        if (!isReplies && request.method === "GET") {
          const authState = await resolveAuthState(request);
          if (options.requireAuthForReads && !authState.authenticated) {
            throw new SiteNoteAuthError("Authentication required");
          }
          const comment = await options.store.get(id);
          if (!comment) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          await checkAuthorize("read", request, authState, comment);
          return jsonResponse({ comment }, 200, corsHeaders);
        }

        if (!isReplies && request.method === "PATCH") {
          const authState = await resolveAuthState(request);
          const raw = await parseJsonBody(request, maxBodyBytes);
          const patch = validateUpdateCommentInput(raw);
          const author = resolveWriteAuthor(authState, undefined);

          const existing = await options.store.get(id);
          if (!existing) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }

          const isEdit = patch.body !== undefined || patch.metadata !== undefined;
          if (isEdit) {
            await checkAuthorize("edit", request, authState, existing);
          }
          if (patch.status !== undefined) {
            await checkAuthorize("resolve", request, authState, existing);
          }

          const updated = await options.store.update(id, {
            ...patch,
            ...(patch.status === "resolved" ? { resolvedBy: author } : {}),
          });
          if (!updated) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          broadcast({ type: "comment.updated", timestamp: updated.updatedAt, comment: updated });
          await runHooks(options.hooks, hookTimeoutMs, (h) => h.onCommentUpdated?.(updated));

          if (options.requireAuthForReads && !authState.authenticated) {
            return jsonResponse({ id: updated.id, status: updated.status }, 200, corsHeaders);
          }
          return jsonResponse({ comment: updated }, 200, corsHeaders);
        }

        if (!isReplies && request.method === "DELETE") {
          const authState = await resolveAuthState(request);
          resolveWriteAuthor(authState, undefined);

          const existing = await options.store.get(id);
          if (!existing) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          await checkAuthorize("delete", request, authState, existing);

          const deleted = await options.store.delete(id);
          if (!deleted) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          broadcast({
            type: "comment.deleted",
            timestamp: new Date().toISOString(),
            id,
            pagePath: existing.pagePath,
          });
          await runHooks(options.hooks, hookTimeoutMs, (h) =>
            h.onCommentDeleted?.(id, existing.pagePath),
          );
          return new Response(null, { status: 204, headers: corsHeaders });
        }

        if (isReplies && request.method === "POST") {
          const authState = await resolveAuthState(request);
          const raw = await parseJsonBody(request, maxBodyBytes);
          const input = validateCreateReplyInput(raw);
          const author = resolveWriteAuthor(authState, input.author);

          const existing = await options.store.get(id);
          if (!existing) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          await checkAuthorize("reply", request, authState, existing);

          const reply: CommentReply = {
            id: randomUUID(),
            body: input.body,
            author,
            createdAt: new Date().toISOString(),
          };
          const updated = await options.store.addReply(id, reply);
          if (!updated) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          broadcast({
            type: "comment.replied",
            timestamp: reply.createdAt,
            comment: updated,
            reply,
          });
          await runHooks(options.hooks, hookTimeoutMs, (h) => h.onReplyAdded?.(updated, reply));

          if (options.requireAuthForReads && !authState.authenticated) {
            return jsonResponse({ reply }, 201, corsHeaders);
          }
          return jsonResponse({ reply, comment: updated }, 201, corsHeaders);
        }
      }

      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    } catch (error) {
      if (error instanceof SiteNoteRateLimitError) {
        return jsonResponse({ error: error.message }, error.statusCode, corsHeaders, {
          "retry-after": String(error.retryAfterSeconds),
        });
      }
      if (
        error instanceof SiteNoteValidationError ||
        error instanceof SiteNoteAuthError ||
        error instanceof SiteNoteForbiddenError ||
        error instanceof SiteNotePayloadTooLargeError ||
        error instanceof SiteNoteUnsupportedMediaTypeError ||
        error instanceof SiteNoteServiceUnavailableError
      ) {
        return jsonResponse({ error: error.message }, error.statusCode, corsHeaders);
      }
      console.error("[sitenote] Unhandled server error:", error);
      return jsonResponse({ error: "Internal server error" }, 500, corsHeaders);
    }
  };
}
