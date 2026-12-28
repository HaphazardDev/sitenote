/**
 * Drop-in Next.js App Router example:
 * Save as `app/api/sitenote/[...slug]/route.ts`
 *
 * Supports GET/POST/PATCH/DELETE + live SSE at `/api/sitenote/events`.
 */
import {
  createBearerAuthResolver,
  createSiteNoteHandler,
  SqliteStore,
} from "@haphazarddev/sitenote/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const store = new SqliteStore({
  filePath: process.env.SITENOTE_DATA_PATH ?? ".sitenote/comments.db",
});

const handler = createSiteNoteHandler({
  basePath: "/api/sitenote",
  store,
  requireAuth: false, // Anonymous/guest allowed when no Bearer token is provided
  authResolver: createBearerAuthResolver(async (token) => {
    // Replace with your app's real session/JWT verification
    if (!token) return null;
    return {
      kind: "authenticated",
      id: "user_123",
      name: "Verified User",
    };
  }),
});

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
