/**
 * Drop-in Next.js App Router example:
 * Save as `app/api/sitenote/[...slug]/route.ts`
 *
 * Supports GET/POST/PATCH/DELETE + live SSE at `/api/sitenote/events`.
 */
import {
  createHmacTokenAuthResolver,
  createOwnershipAuthorizer,
  createSiteNoteHandler,
  SqliteStore,
} from "@haphazarddev/sitenote/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const store = new SqliteStore({
  filePath: process.env.SITENOTE_DATA_PATH ?? ".sitenote/comments.db",
});

const hmacSecret = process.env.SITENOTE_HMAC_SECRET;
// Fail closed if SITENOTE_HMAC_SECRET is not configured in production
const authResolver = hmacSecret
  ? createHmacTokenAuthResolver(hmacSecret)
  : async () => ({ authenticated: false });

const handler = createSiteNoteHandler({
  basePath: "/api/sitenote",
  store,
  authResolver,
  authorize: createOwnershipAuthorizer(),
  requireAuth: Boolean(hmacSecret),
  requireAuthForReads: false,
  cors: {
    origin: process.env.NEXT_PUBLIC_APP_ORIGIN ?? "http://localhost:3000",
    allowCredentials: true,
  },
});

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
