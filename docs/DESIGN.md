# SiteNote (`@haphazarddev/sitenote`) Architecture & Design

## 1. Goals

SiteNote is a lightweight, embeddable commenting plugin for any web application, published as a single package (`@haphazarddev/sitenote`) with clean subpath exports:

- **Drop into any web app**: Distributed as a framework-agnostic Web Component (`<sitenote-widget>`) with Shadow DOM style isolation, consumable via a single `<script>` tag or ESM import.
- **Page & element targeting**: Supports whole-page notes and element-anchored pins with resilient selector generation (`data-testid`, stable `#id`, semantic attributes, and `nth-child` fallbacks) plus rich DOM context.
- **Desktop & mobile-first ergonomics**: Works smoothly with mouse hover/click on desktop and tap-without-drag + responsive bottom sheet on mobile browsers.
- **Configurable backend**: Ships a tiny, language-agnostic HTTP JSON contract alongside both an embeddable Web Fetch handler (`@haphazarddev/sitenote/server`) and a standalone deployable Node server (`sitenote-server`).
- **Optional, pluggable auth**: Works anonymously or with guest names out of the box, while letting host apps pass existing Bearer tokens, session cookies, or proxy identity headers so verified authors are recorded cleanly.
- **Local AI agent extensibility**: Persists comments to a local SQLite database (WAL mode) or atomic JSON file, paired with the `sitenote` CLI so any local coding agent (including custom pi extensions!) can query, watch, reply to, and resolve comments — plus a `CommentHook` seam for webhooks or MCP bridges.

---

## 2. System Architecture

```mermaid
flowchart LR
  subgraph Browser["Host Web App (Desktop or Mobile)"]
    W["<sitenote-widget> (Shadow DOM)"]
    AUTH["Optional Host Auth Hooks\n(getAuthHeaders / credentials / user)"]
    AUTH --> W
  end

  subgraph Backend["Configurable Backend (Own App or Standalone Server)"]
    API["HTTP JSON API (/api/comments)"]
    AR["Pluggable AuthResolver"]
    HOOKS["Extensible CommentHooks\n(Webhooks / Logs / Future MCP)"]
    API --> AR
    API --> HOOKS
  end

  subgraph Storage["Local or Deployed Storage"]
    DB["SQLite (.sitenote/comments.db)\nor JSON (.sitenote/comments.json)"]
  end

  subgraph Agents["Local AI Agents & Developers"]
    CLI["sitenote CLI (list / show / watch / resolve)"]
    AGENT["Coding Agent / Pi Extension"]
    AGENT --> CLI
  end

  W -- "HTTP JSON + optional Auth" --> API
  API --> DB
  CLI -- "Direct local read/write\nor HTTP --endpoint" --> DB
  CLI -. "Optional HTTP mode" .-> API
```

---

## 3. Package Subpaths & Layout

| Subpath / File | Purpose |
| --- | --- |
| `@haphazarddev/sitenote` / `/widget` ([src/widget](../src/widget)) | Shadow DOM `<sitenote-widget>` Web Component, DOM selector engine, desktop + mobile UX. |
| `@haphazarddev/sitenote/widget/iife` (`dist/widget/sitenote.iife.js`) | Standalone browser `<script>` bundle (~11 kB gzipped, zero runtime deps). |
| `@haphazarddev/sitenote/core` ([src/core](../src/core)) | Shared TypeScript types, zero-dep input validators, URL path normalizers, and agent Markdown formatters. |
| `@haphazarddev/sitenote/server` ([src/server](../src/server)) | Framework-agnostic Fetch API handler (`createSiteNoteHandler`), Node adapter (`toNodeHandler`), standalone server (`sitenote-server`), `SqliteStore`, `JsonFileStore`, auth resolvers, and webhook hooks. |
| `@haphazarddev/sitenote/cli` ([src/cli](../src/cli)) | Agent-friendly CLI (`sitenote list/show/reply/resolve/watch/serve`) and programmatic `openCommentSource` helper (also easy to import directly inside a pi extension!). |
| [examples/demo](../examples/demo) | Interactive responsive demo page with a live Auth Mode switcher (Anonymous / Alice / Bob). |

---

## 4. Key Design Decisions

### 4.1 Shadow DOM Isolation
Embedding third-party UI into arbitrary web apps commonly breaks due to Tailwind resets, global CSS rules, or `z-index` clashes. Mounting the entire widget (overlay, highlight box, pins, drawer/bottom sheet, and launcher) inside `<sitenote-widget>`'s Shadow Root with `:host { all: initial; }` isolates styles completely in both directions.

### 4.2 Desktop vs. Mobile Browser UX
- **Desktop**: Hovering in Pick Element mode highlights DOM nodes live with a tag/selector label; clicking intercepts the event in the capture phase and opens the composer inside the side panel. `Esc` cancels picking; `Cmd/Ctrl+Enter` submits.
- **Mobile**:
  - During Pick Element mode on touch screens, SiteNote tracks `touchstart` → `touchend` displacement: gestures moving `> 12px` scroll the page normally, while deliberate taps (`<= 12px`) select the tapped element and prevent underlying link navigation or form submission.
  - On viewports `< 640px`, the panel automatically adapts into a **bottom sheet** with `env(safe-area-inset-bottom)` padding, touch targets `>= 38px`, and `16px` input font sizes to prevent iOS Safari auto-zoom.

### 4.3 Resilient Element Targeting for Both UI Pins and AI Agents
Every element comment stores two complementary layers:
1. **Re-anchoring data** (`selector`, `fallbackSelectors`, `relativePosition: { xRatio, yRatio }`) so numbered pins stay accurately attached across responsive layouts and minor DOM changes.
2. **Semantic agent context** (`tagName`, `dataTestId`, `ariaLabel`, `role`, `textSnippet`, `outerHtmlSnippet`, `environment.viewport`, `environment.deviceType`, and optional `sourceHint` from `data-component` / `data-source-file` attributes) so an AI coding agent can immediately locate the source component and reproduce the exact viewport issue.

### 4.4 Optional & Pluggable Authentication
Auth is decoupled into two clean seams:
- **Client side**: `getAuthHeaders()` (e.g. returning `Authorization: Bearer <token>`), `credentials: 'include'` (for session cookies), and `user` (display hint). When omitted, users post anonymously or with an optional guest name remembered in `localStorage`.
- **Server side**: `authResolver(request)` verifies credentials and returns `{ authenticated: true, author }`. **Server-verified identity always overrides any client-supplied `author` field**, preventing spoofing. Set `requireAuth: true` to reject unauthenticated writes with `401`.

### 4.5 Local AI Agent & Pi Extension Extensibility
1. **CLI workflow**: The server writes to `.sitenote/comments.db` (SQLite WAL mode — safe for concurrent reads/writes) or `.sitenote/comments.json`. Any agent can run `sitenote list --format prompt`, make edits, and close threads with `sitenote resolve <id> --note "..."`.
2. **Direct JS/TS import for Pi extensions**: Import `openCommentSource` from `@haphazarddev/sitenote/cli` (or `SqliteStore` / `JsonFileStore` from `@haphazarddev/sitenote/server`) inside a pi extension to register native tools without spawning a subprocess.
3. **Real-time streaming & webhooks**: Use `sitenote watch --format json` or attach `createWebhookHook({ url })` to push incoming comments immediately into an agent loop or external service.
