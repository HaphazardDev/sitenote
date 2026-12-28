import { createHmac, timingSafeEqual } from "node:crypto";
import {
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
 */
export function createStaticTokenAuthResolver(
  tokens: Record<string, Omit<CommentAuthor, "kind">>,
): AuthResolver {
  return createBearerAuthResolver((token) => {
    const user = tokens[token];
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
 * (e.g. Cloudflare Access, Tailscale, nginx auth_request) that sets trusted identity headers.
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
    const id = request.headers.get(idHeader) ?? undefined;
    const name = request.headers.get(nameHeader) ?? undefined;
    const email = request.headers.get(emailHeader) ?? undefined;
    if (!id && !email && !name) {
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
