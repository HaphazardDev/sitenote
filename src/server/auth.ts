import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Authorizer,
  type AuthResolver,
  type CommentAuthor,
  SiteNoteAuthError,
} from "../core/index.js";

export interface TokenVerifier {
  (token: string, request: Request): Promise<CommentAuthor | null> | CommentAuthor | null;
}

/**
 * Extracts a Bearer token if provided and verifies it with `verifyToken`.
 * If no Authorization header is present, returns `{ authenticated: false }` so anonymous/guest
 * comments still work unless `requireAuth: true` is configured on the handler.
 */
export function createBearerAuthResolver(verifyToken: TokenVerifier): AuthResolver {
  return async (request: Request) => {
    const header = request.headers.get("authorization");
    if (!header) {
      return { authenticated: false };
    }
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) {
      throw new SiteNoteAuthError("Malformed Authorization header (expected 'Bearer <token>')");
    }
    const author = await verifyToken(match[1].trim(), request);
    if (!author) {
      throw new SiteNoteAuthError("Invalid or expired authentication token");
    }
    return {
      authenticated: true,
      author: {
        ...author,
        kind: "authenticated",
      },
    };
  };
}

/**
 * Convenience resolver for demos or lightweight standalone deployments using a static token map.
 * Copies entries into a Map and validates configured identities at startup to prevent
 * `Object.prototype` property lookup bypasses.
 */
export function createStaticTokenAuthResolver(
  tokens: Record<string, Omit<CommentAuthor, "kind">>,
): AuthResolver {
  const tokenMap = new Map<string, Omit<CommentAuthor, "kind">>();
  for (const [token, identity] of Object.entries(tokens)) {
    if (!token || typeof token !== "string" || !token.trim()) {
      throw new Error("Static auth token must be a non-empty string");
    }
    if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
      throw new Error(`Invalid author identity configured for static token`);
    }
    if (!identity.id && !identity.email && !identity.name) {
      throw new Error(`Static auth identity must specify at least id, email, or name`);
    }
    tokenMap.set(token, {
      ...(identity.id ? { id: String(identity.id) } : {}),
      ...(identity.name ? { name: String(identity.name) } : {}),
      ...(identity.email ? { email: String(identity.email) } : {}),
      ...(identity.avatarUrl ? { avatarUrl: String(identity.avatarUrl) } : {}),
    });
  }

  return createBearerAuthResolver((token) => {
    const user = tokenMap.get(token);
    if (!user) return null;
    return { ...user, kind: "authenticated" };
  });
}

export interface HmacTokenPayload {
  id?: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  /** Expiration unix timestamp in seconds */
  exp?: number;
}

/**
 * Mints a compact zero-dependency HMAC-SHA256 signed token (`base64url(payload).base64url(sig)`)
 * that a host app backend can issue to its logged-in users for a standalone SiteNote server.
 */
export function signHmacToken(
  payload: HmacTokenPayload,
  secret: string,
  options?: { ttlSeconds?: number },
): string {
  if (!secret) {
    throw new Error("HMAC secret must be non-empty");
  }
  const body: HmacTokenPayload = {
    ...payload,
    ...(options?.ttlSeconds && !payload.exp
      ? { exp: Math.floor(Date.now() / 1000) + options.ttlSeconds }
      : {}),
  };
  const encoded = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

/**
 * Verifies Bearer tokens created with `signHmacToken` using constant-time comparison.
 */
export function createHmacTokenAuthResolver(secret: string): AuthResolver {
  if (!secret) {
    throw new Error("HMAC secret must be non-empty");
  }
  return createBearerAuthResolver((token) => {
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expected = createHmac("sha256", secret).update(encoded).digest();
    let provided: Buffer;
    try {
      provided = Buffer.from(sig, "base64url");
    } catch {
      return null;
    }
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return null;
    }
    try {
      const payload = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      ) as HmacTokenPayload;
      if (typeof payload.exp === "number" && payload.exp < Math.floor(Date.now() / 1000)) {
        return null;
      }
      if (!payload.id && !payload.email && !payload.name) {
        return null;
      }
      return {
        kind: "authenticated",
        ...(payload.id ? { id: String(payload.id) } : {}),
        ...(payload.name ? { name: String(payload.name) } : {}),
        ...(payload.email ? { email: String(payload.email) } : {}),
        ...(payload.avatarUrl ? { avatarUrl: String(payload.avatarUrl) } : {}),
      };
    } catch {
      return null;
    }
  });
}

/**
 * Convenience resolver for deployments sitting behind an authenticating gateway or reverse proxy
 * (e.g. Cloudflare Access, Tailscale, nginx auth_request) that strips untrusted client headers
 * and injects verified identity headers. Requires an `id` or `email` header (never display name alone).
 */
export function createTrustedHeaderAuthResolver(options?: {
  idHeader?: string;
  nameHeader?: string;
  emailHeader?: string;
}): AuthResolver {
  const idHeader = options?.idHeader ?? "x-user-id";
  const nameHeader = options?.nameHeader ?? "x-user-name";
  const emailHeader = options?.emailHeader ?? "x-user-email";

  return (request: Request) => {
    const id = request.headers.get(idHeader)?.trim() || undefined;
    const email = request.headers.get(emailHeader)?.trim() || undefined;
    const name = request.headers.get(nameHeader)?.trim() || undefined;
    if (!id && !email) {
      return { authenticated: false };
    }
    return {
      authenticated: true,
      author: {
        kind: "authenticated",
        ...(id ? { id } : {}),
        ...(name ? { name } : {}),
        ...(email ? { email } : {}),
      },
    };
  };
}

export interface OwnershipAuthorizerOptions {
  /** Verified author IDs allowed to edit, resolve, or delete any comment. */
  adminIds?: string[];
  /** Allow any authenticated user to resolve/reopen comments (default: true). */
  allowAuthenticatedResolve?: boolean;
  /** Allow anonymous/guest users to resolve/reopen comments (default: false). */
  allowAnonymousResolve?: boolean;
}

/**
 * Production-safe authorization helper:
 * - `read`, `create`, `reply`: allowed (subject to handler's `requireAuth` / `requireAuthForReads`)
 * - `edit`, `delete`: only the authenticated comment author (matching `id` or `email`) or an admin
 * - `resolve`: admins, the comment author, or any authenticated user when `allowAuthenticatedResolve` is true
 */
export function createOwnershipAuthorizer(options: OwnershipAuthorizerOptions = {}): Authorizer {
  const admins = new Set(options.adminIds ?? []);
  const allowAuthResolve = options.allowAuthenticatedResolve ?? true;
  const allowAnonResolve = options.allowAnonymousResolve ?? false;

  return ({ action, authenticated, author, comment }) => {
    if (action === "read" || action === "create" || action === "reply") {
      return true;
    }

    if (authenticated && author?.id && admins.has(author.id)) {
      return true;
    }

    const isOwner = Boolean(
      authenticated &&
        author &&
        comment?.author.kind === "authenticated" &&
        ((author.id && comment.author.id && author.id === comment.author.id) ||
          (author.email && comment.author.email && author.email === comment.author.email)),
    );

    if (action === "edit" || action === "delete") {
      return isOwner;
    }

    if (action === "resolve") {
      if (isOwner) return true;
      if (authenticated) return allowAuthResolve;
      return allowAnonResolve;
    }

    return false;
  };
}
