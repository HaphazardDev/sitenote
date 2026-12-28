import { randomUUID } from "node:crypto";
import {
  type AuthResolver,
  type Comment,
  type CommentAuthor,
  type CommentHook,
  type CommentReply,
  type CommentStore,
  type ListCommentsFilter,
  type SiteNoteEvent,
  normalizeGuestAuthor,
  normalizePagePath,
  SiteNoteAuthError,
  SiteNotePayloadTooLargeError,
  SiteNoteRateLimitError,
  SiteNoteValidationError,
  validateCreateCommentInput,
  validateCreateReplyInput,
  validateUpdateCommentInput,
} from "../core/index.js";

export interface CorsOptions {
  /** Allowed origin(s). Defaults to "*" (reflects Origin header when credentials are enabled). */
  origin?: string | string[] | ((origin: string) => boolean);
  allowCredentials?: boolean;
  allowHeaders?: string[];
}

export interface RateLimitOptions {
  /** Sliding window duration in ms (default: 60_000). */
  windowMs?: number;
  /** Maximum write requests per client key per window (default: 120). */
  maxWrites?: number;
  /** Custom client identifier extractor (defaults to x-forwarded-for / x-real-ip / "global"). */
  keyGenerator?: (request: Request) => string;
}

export interface SiteNoteHandlerOptions {
  store: CommentStore;
  /** Optional prefix stripped from incoming request pathnames (default: "/api"). */
  basePath?: string;
  /** Optional pluggable auth resolver. When omitted, all requests are treated as guest/anonymous. */
  authResolver?: AuthResolver;
  /** Require verified authentication for write operations (default: false). */
  requireAuth?: boolean;
  /** Require verified authentication for read operations too (default: false). */
  requireAuthForReads?: boolean;
  /** Extensible hooks notified on comment mutations. */
  hooks?: CommentHook[];
  /** CORS configuration (enabled by default for easy cross-origin widget embedding). */
  cors?: CorsOptions | false;
  /** Max JSON body size in bytes for write requests (default: 600_000 ~600 KB). */
  maxBodyBytes?: number;
  /** Sliding-window rate limit for write requests (set `false` to disable). */
  rateLimit?: RateLimitOptions | false;
  /** Heartbeat interval in ms for SSE connections (default: 25_000). */
  sseHeartbeatMs?: number;
}

const DEFAULT_ALLOW_HEADERS = ["Content-Type", "Authorization", "X-Requested-With"];
const DEFAULT_MAX_BODY_BYTES = 600_000;

interface SseSubscriber {
  pagePath?: string;
  send: (event: SiteNoteEvent) => void;
}

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxWrites: number;
  private readonly keyGen: (req: Request) => string;

  constructor(opts: RateLimitOptions) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.maxWrites = opts.maxWrites ?? 120;
    this.keyGen =
      opts.keyGenerator ??
      ((req) =>
        req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        req.headers.get("x-real-ip") ||
        "local");
  }

  check(request: Request): void {
    const key = this.keyGen(request);
    const now = Date.now();
    const cutoff = now - this.windowMs;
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
    this.hits.set(key, timestamps);

    // Occasional cleanup to avoid unbounded map growth
    if (this.hits.size > 2000) {
      for (const [k, list] of this.hits.entries()) {
        if (list.every((t) => t <= cutoff)) this.hits.delete(k);
      }
    }
  }
}

function buildCorsHeaders(request: Request, cors: CorsOptions | false | undefined): Headers {
  const headers = new Headers();
  if (cors === false) return headers;

  const opts: CorsOptions = cors ?? {};
  const reqOrigin = request.headers.get("origin");
  const allowCredentials = opts.allowCredentials ?? false;

  let allowOrigin: string | null = "*";
  if (opts.origin === undefined || opts.origin === "*") {
    allowOrigin = allowCredentials && reqOrigin ? reqOrigin : "*";
  } else if (typeof opts.origin === "string") {
    allowOrigin = opts.origin;
  } else if (Array.isArray(opts.origin)) {
    allowOrigin = reqOrigin && opts.origin.includes(reqOrigin) ? reqOrigin : null;
  } else if (typeof opts.origin === "function") {
    allowOrigin = reqOrigin && opts.origin(reqOrigin) ? reqOrigin : null;
  }

  if (allowOrigin) {
    headers.set("access-control-allow-origin", allowOrigin);
    if (allowOrigin !== "*") {
      headers.set("vary", "Origin");
    }
  }
  if (allowCredentials) {
    headers.set("access-control-allow-credentials", "true");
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

async function runHooks(
  hooks: CommentHook[] | undefined,
  fn: (hook: CommentHook) => Promise<void> | void,
): Promise<void> {
  if (!hooks?.length) return;
  const results = await Promise.allSettled(hooks.map((hook) => fn(hook)));
  for (const r of results) {
    if (r.status === "rejected") {
      console.warn("[sitenote] Hook error:", r.reason);
    }
  }
}

async function parseJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new SiteNotePayloadTooLargeError(`Request body exceeds limit of ${maxBytes} bytes`);
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    throw new SiteNoteValidationError("Failed to read request body");
  }

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new SiteNotePayloadTooLargeError(`Request body exceeds limit of ${maxBytes} bytes`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new SiteNoteValidationError("Invalid JSON request body");
  }
}

/**
 * Framework-agnostic Web Fetch API handler implementing the SiteNote backend specification,
 * including live Server-Sent Events (`GET /events`), optional rate limiting, and payload caps.
 */
export function createSiteNoteHandler(
  options: SiteNoteHandlerOptions,
): (request: Request) => Promise<Response> {
  const basePath = options.basePath ?? "/api";
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const heartbeatMs = options.sseHeartbeatMs ?? 25_000;
  const limiter =
    options.rateLimit === false ? null : new SlidingWindowRateLimiter(options.rateLimit ?? {});
  const subscribers = new Set<SseSubscriber>();

  const broadcast = (event: SiteNoteEvent) => {
    const eventPagePath =
      event.type === "comment.deleted" ? undefined : event.comment.pagePath;
    for (const sub of subscribers) {
      if (sub.pagePath && eventPagePath && sub.pagePath !== eventPagePath) {
        continue;
      }
      try {
        sub.send(event);
      } catch {
        subscribers.delete(sub);
      }
    }
  };

  const resolveAuthor = async (
    request: Request,
    clientAuthor: Partial<CommentAuthor> | undefined,
    mustBeAuthenticated: boolean,
  ): Promise<CommentAuthor> => {
    const auth = options.authResolver
      ? await options.authResolver(request)
      : { authenticated: false };

    if (auth.authenticated && auth.author) {
      return { ...auth.author, kind: "authenticated" };
    }
    if (mustBeAuthenticated) {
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
            liveEvents: true,
          },
          200,
          corsHeaders,
        );
      }

      // GET /events (Server-Sent Events for live browser & agent streaming)
      if (request.method === "GET" && routePath === "/events") {
        if (options.requireAuthForReads) {
          await resolveAuthor(request, undefined, true);
        }
        const pagePathParam = url.searchParams.get("pagePath") ?? undefined;
        const filterPagePath = pagePathParam
          ? normalizePagePath(pagePathParam, pagePathParam)
          : undefined;

        const encoder = new TextEncoder();
        let subscriber: SseSubscriber | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

        const cleanup = () => {
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (subscriber) {
            subscribers.delete(subscriber);
            subscriber = null;
          }
        };

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const safeEnqueue = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                cleanup();
              }
            };

            subscriber = {
              pagePath: filterPagePath,
              send: (event) => {
                safeEnqueue(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
              },
            };
            subscribers.add(subscriber);

            safeEnqueue(`: connected\n\n`);
            heartbeatTimer = setInterval(() => {
              safeEnqueue(`: ping ${Date.now()}\n\n`);
            }, heartbeatMs);
            heartbeatTimer.unref?.();

            request.signal?.addEventListener(
              "abort",
              () => {
                cleanup();
                try {
                  controller.close();
                } catch {
                  // Already closed
                }
              },
              { once: true },
            );
          },
          cancel() {
            cleanup();
          },
        });

        const headers = new Headers(corsHeaders);
        headers.set("content-type", "text/event-stream; charset=utf-8");
        headers.set("cache-control", "no-cache, no-transform");
        headers.set("connection", "keep-alive");
        headers.set("x-accel-buffering", "no");
        return new Response(stream, { status: 200, headers });
      }

      // GET /comments
      if (request.method === "GET" && routePath === "/comments") {
        if (options.requireAuthForReads) {
          await resolveAuthor(request, undefined, true);
        }
        const statusParam = url.searchParams.get("status");
        const limitParam = url.searchParams.get("limit");
        const pagePathParam = url.searchParams.get("pagePath") ?? undefined;
        const pageUrlParam = url.searchParams.get("pageUrl") ?? undefined;
        const sinceParam = url.searchParams.get("since") ?? undefined;

        const filter: ListCommentsFilter = {
          ...(pagePathParam ? { pagePath: normalizePagePath(pagePathParam, pagePathParam) } : {}),
          ...(pageUrlParam ? { pageUrl: pageUrlParam } : {}),
          ...(statusParam === "open" || statusParam === "resolved" || statusParam === "all"
            ? { status: statusParam }
            : {}),
          ...(sinceParam ? { since: sinceParam } : {}),
          ...(limitParam && Number.isFinite(Number(limitParam))
            ? { limit: Math.max(1, Math.min(500, Number(limitParam))) }
            : {}),
        };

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
        const raw = await parseJsonBody(request, maxBodyBytes);
        const input = validateCreateCommentInput(raw);
        const author = await resolveAuthor(request, input.author, Boolean(options.requireAuth));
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
        await runHooks(options.hooks, (h) => h.onCommentCreated?.(created));
        return jsonResponse({ comment: created }, 201, corsHeaders);
      }

      // Match /comments/:id and /comments/:id/replies
      const commentMatch = /^\/comments\/([^/]+)(\/replies)?$/.exec(routePath);
      if (commentMatch) {
        const id = decodeURIComponent(commentMatch[1]);
        const isReplies = Boolean(commentMatch[2]);

        if (!isReplies && request.method === "GET") {
          if (options.requireAuthForReads) {
            await resolveAuthor(request, undefined, true);
          }
          const comment = await options.store.get(id);
          if (!comment) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          return jsonResponse({ comment }, 200, corsHeaders);
        }

        if (!isReplies && request.method === "PATCH") {
          const raw = await parseJsonBody(request, maxBodyBytes);
          const patch = validateUpdateCommentInput(raw);
          const author = await resolveAuthor(request, undefined, Boolean(options.requireAuth));
          const updated = await options.store.update(id, {
            ...patch,
            ...(patch.status === "resolved" ? { resolvedBy: author } : {}),
          });
          if (!updated) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          broadcast({ type: "comment.updated", timestamp: updated.updatedAt, comment: updated });
          await runHooks(options.hooks, (h) => h.onCommentUpdated?.(updated));
          return jsonResponse({ comment: updated }, 200, corsHeaders);
        }

        if (!isReplies && request.method === "DELETE") {
          await resolveAuthor(request, undefined, Boolean(options.requireAuth));
          const deleted = await options.store.delete(id);
          if (!deleted) {
            return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
          }
          broadcast({ type: "comment.deleted", timestamp: new Date().toISOString(), id });
          await runHooks(options.hooks, (h) => h.onCommentDeleted?.(id));
          return new Response(null, { status: 204, headers: corsHeaders });
        }

        if (isReplies && request.method === "POST") {
          const raw = await parseJsonBody(request, maxBodyBytes);
          const input = validateCreateReplyInput(raw);
          const author = await resolveAuthor(request, input.author, Boolean(options.requireAuth));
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
          await runHooks(options.hooks, (h) => h.onReplyAdded?.(updated, reply));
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
        error instanceof SiteNotePayloadTooLargeError
      ) {
        return jsonResponse({ error: error.message }, error.statusCode, corsHeaders);
      }
      console.error("[sitenote] Unhandled server error:", error);
      return jsonResponse({ error: "Internal server error" }, 500, corsHeaders);
    }
  };
}
