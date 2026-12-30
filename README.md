# `@haphazarddev/sitenote`

An embeddable page & element commenting plugin for any web app — built for desktop & mobile browsers, pluggable optional auth, simple self-hosted or embedded backends, and local AI coding agent workflows.

- **Architecture & design**: [`docs/DESIGN.md`](docs/DESIGN.md)
- **HTTP backend specification**: [`docs/BACKEND_SPEC.md`](docs/BACKEND_SPEC.md)

---

## Features

- **Framework-agnostic Web Component (`<sitenote-widget>`)** — Shadow DOM CSS isolation (~16 kB gzipped), works via `<script>` tag or SSR-safe ESM import (with optional CSP `styleNonce`).
- **Desktop & mobile-first UX** — Hover picking + `Alt+C` shortcut on desktop; scroll-safe tap picking, **↑ Parent / ↓** DOM nudging, keyboard-scrollable bottom sheet, orphaned element detection, and `?sitenote=<id>` deep links.
- **Rich AI agent context (privacy-first)** — Auto-detects React/Vue/Svelte dev component source hints + `data-component` attributes, strips sensitive URL query params & HTML attributes, supports opt-in `captureDiagnostics: true` + `redact` hooks, and compressed screenshot attachments (`sitenote show <id> --save-attachments ./dir`).
- **Live updates & production hardening** — Built-in Server-Sent Events (`GET /api/events`) with Bearer/cookie support and backpressure protection, transactional SQLite + interprocess-locked JSON storage, streaming payload caps, rate limiting, and pluggable auth/ownership authorization.

## Quickstart

```bash
pnpm install
pnpm build
pnpm test
```

### Run the interactive desktop & mobile demo

```bash
pnpm dev:demo
```

Open `http://localhost:4747` on desktop (or run `HOST=0.0.0.0 pnpm dev:demo` and open `http://<your-lan-ip>:4747` on your phone).
Click **+ Note** to pick an element, or **Comments** to leave a page-level note. Switch the **Host App Auth** dropdown at the top to test anonymous/guest comments vs. authenticated Bearer token comments.

---

## Using the Widget in Any Web App

### Option A: Single `<script>` tag (zero build step)

```html
<script
  src="https://your-host/sitenote.iife.js"
  data-endpoint="http://localhost:4747/api"
  data-theme="auto"
></script>
```

### Option B: ESM import with optional host-app auth

```ts
import { initSiteNote } from "@haphazarddev/sitenote";

initSiteNote({
  endpoint: "https://your-app.com/api/sitenote",
  // Reuse your app's existing auth (completely optional)
  getAuthHeaders: async () => {
    const token = await getAccessToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  },
  // Or use cookie sessions:
  // credentials: "include",
  user: () => currentUser, // Optional display hint
  allowAnonymous: true,    // Fall back to guest/anonymous when logged out
});
```

---

## Deploying or Embedding the Backend

### Option A: Standalone server (SQLite, JSON, or Docker)

```bash
# SQLite (default, WAL mode -> .sitenote/comments.db)
npx sitenote serve --port 4747

# Human-readable JSON file (-> .sitenote/comments.json)
npx sitenote serve --port 4747 --storage json

# With stateless HS256 signed Bearer tokens (minted via `signHmacToken`)
SITENOTE_HMAC_SECRET="your-secret" npx sitenote serve --port 4747

# Docker (persisting SQLite DB to a volume)
docker build -t sitenote .
docker run -p 4747:4747 -v sitenote-data:/data sitenote
```

See also the drop-in Next.js App Router example in [`examples/nextjs-route.ts`](examples/nextjs-route.ts).

### Option B: Embed into your own Node / Next.js / Hono / Worker backend

```ts
import {
  createSiteNoteHandler,
  createBearerAuthResolver,
  SqliteStore,
} from "@haphazarddev/sitenote/server";

const handler = createSiteNoteHandler({
  basePath: "/api/sitenote",
  store: new SqliteStore({ filePath: ".sitenote/comments.db" }),
  authResolver: createBearerAuthResolver(async (token) => {
    const session = await verifyJwt(token);
    return session
      ? { kind: "authenticated", id: session.sub, name: session.name, email: session.email }
      : null;
  }),
  requireAuth: false, // Allow anonymous/guest comments if no token is sent
});

// Next.js App Router (app/api/sitenote/[...slug]/route.ts):
export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
```

Or implement the 6 endpoints in any language following [`docs/BACKEND_SPEC.md`](docs/BACKEND_SPEC.md).

---

## Using SiteNote with Local AI Coding Agents (and Pi Extensions)

By default, local comments are saved to `.sitenote/comments.db` (or `.sitenote/comments.json`).

### Via CLI

```bash
# List open comments as rich agent-ready Markdown (selector, text, HTML snippet, viewport)
npx sitenote list --format prompt

# Filter to a specific route or output machine-readable JSON
npx sitenote list --page /pricing --format json

# Inspect one comment by short ID prefix
npx sitenote show 12345678

# Reply & mark resolved after making a fix
npx sitenote resolve 12345678 --author "Agent" --note "Fixed mobile button overflow"

# Stream incoming comments in real time
npx sitenote watch --format json

# Or target a running remote/local HTTP backend instead of a local file
npx sitenote list --endpoint http://localhost:4747/api --format prompt
```

### Programmatically (e.g. inside a Pi extension)

```ts
import { openCommentSource } from "@haphazarddev/sitenote/cli";
import { formatCommentListForAgent } from "@haphazarddev/sitenote/core";

const source = openCommentSource({ cwd: process.cwd() });
const openComments = await source.list({ status: "open" });
console.log(formatCommentListForAgent(openComments));
await source.close?.();
```

### Drop-in snippet for `AGENTS.md` / `CLAUDE.md`

```markdown
## SiteNote UI Feedback
When asked to address page comments or UI feedback:
1. Run `npx sitenote list --format prompt` to inspect open comments with DOM selectors and viewport info.
2. Locate and fix the referenced UI components in the codebase.
3. For each addressed comment, run `npx sitenote resolve <id-prefix> --note "<brief summary of fix>"`.
```
