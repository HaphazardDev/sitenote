# SiteNote HTTP Backend Specification

Any web app backend (Node, Go, Python, Rails, Cloudflare Workers, Next.js Route Handlers, etc.) can implement SiteNote by exposing the following JSON endpoints under a configurable base URL (for example `/api/sitenote`).

---

## Endpoints

### `GET {base}/health`
Health check.

**Response `200 OK`**
```json
{
  "ok": true,
  "storage": "sqlite",
  "version": "0.1.0",
  "authRequired": false,
  "liveEvents": true
}
```

---

### `GET {base}/events` *(optional, for real-time updates)*
Server-Sent Events (`text/event-stream`) stream emitting comment lifecycle updates in real time.

**Query Parameters (optional)**
- `pagePath`: filter stream to a single route (e.g. `/pricing`)

**Event Types**
- `event: comment.created` → `{ "type": "comment.created", "timestamp": "...", "comment": Comment }`
- `event: comment.updated` → `{ "type": "comment.updated", "timestamp": "...", "comment": Comment }`
- `event: comment.replied` → `{ "type": "comment.replied", "timestamp": "...", "comment": Comment, "reply": CommentReply }`
- `event: comment.deleted` → `{ "type": "comment.deleted", "timestamp": "...", "id": "..." }`

---

### `GET {base}/comments`
List comments, ordered newest first (`createdAt DESC`).

**Query Parameters (all optional)**
- `pagePath`: normalized path string (e.g. `/pricing`)
- `pageUrl`: exact full page URL
- `status`: `open` | `resolved` | `all`
- `since`: ISO-8601 timestamp (returns comments created after this timestamp)
- `limit`: max items to return (1–500)

**Response `200 OK`**
```json
{
  "comments": [ /* Comment[] */ ]
}
```

---

### `POST {base}/comments`
Create a new page or element comment.

**Request Body**
```json
{
  "pageUrl": "http://localhost:3000/pricing",
  "pagePath": "/pricing",
  "pageTitle": "Pricing",
  "body": "Upgrade CTA wraps awkwardly on iPhone SE",
  "target": {
    "mode": "element",
    "selector": "[data-testid=\"choose-pro\"]",
    "fallbackSelectors": ["main > section:nth-child(2) > article:nth-child(2) > button"],
    "tagName": "button",
    "dataTestId": "choose-pro",
    "textSnippet": "Upgrade to Pro",
    "outerHtmlSnippet": "<button class=\"btn btn-primary\" data-testid=\"choose-pro\">",
    "relativePosition": { "xRatio": 0.52, "yRatio": 0.48 }
  },
  "author": { "name": "Sam" },
  "environment": {
    "url": "http://localhost:3000/pricing",
    "viewport": { "width": 375, "height": 667 },
    "deviceType": "mobile"
  }
}
```

For a whole-page comment, set `"target": { "mode": "page", "scrollPosition": { "x": 0, "y": 240 } }`.

**Auth Rules**
- If the backend verifies credentials (Bearer token, session cookie, or trusted proxy header), it sets `author.kind = "authenticated"` using server-verified user data and **ignores** client-supplied `author`.
- Otherwise, if auth is optional, it stores `author.kind = "guest"` (when name/email is provided) or `"anonymous"`.
- If auth is required and missing/invalid, return `401 Unauthorized`.

**Response `201 Created`**
```json
{
  "comment": { /* Comment */ }
}
```

---

### `GET {base}/comments/:id`
Fetch a single comment by ID.

- `200 OK` → `{ "comment": Comment }`
- `404 Not Found` → `{ "error": "Comment not found" }`

---

### `PATCH {base}/comments/:id`
Update a comment's `status` (`"open"` | `"resolved"`), `body`, or `metadata`.

**Request Body**
```json
{
  "status": "resolved"
}
```

**Response `200 OK`**
```json
{
  "comment": { /* updated Comment */ }
}
```

---

### `POST {base}/comments/:id/replies`
Append a reply to an existing comment thread.

**Request Body**
```json
{
  "body": "Fixed flex wrapping on viewports < 400px.",
  "author": { "name": "Agent" }
}
```

**Response `201 Created`**
```json
{
  "reply": { /* CommentReply */ },
  "comment": { /* updated Comment */ }
}
```

---

### `DELETE {base}/comments/:id`
Delete a comment.

- `204 No Content` on success
- `404 Not Found` if not found

---

## Error Format

All error responses return JSON:
```json
{
  "error": "Human-readable error message"
}
```
with standard HTTP status codes (`400` validation error, `401` auth error, `404` not found, `500` server error).
