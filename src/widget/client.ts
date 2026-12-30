import type {
  Comment,
  CommentAuthor,
  CommentReply,
  CreateCommentInput,
  CreateReplyInput,
  ListCommentsFilter,
  SiteNoteEvent,
  UpdateCommentInput,
} from "../core/index.js";

export interface SiteNoteClientConfig {
  /** Base API URL (e.g. "http://localhost:4747/api") */
  endpoint: string;
  /** Optional auth header callback so the widget reuses the host app's auth tokens */
  getAuthHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Optional Fetch credentials mode (set "include" for cookie-based auth) */
  credentials?: RequestCredentials;
}

const MAX_SSE_BUFFER_CHARS = 1_000_000;

export class SiteNoteClient {
  readonly endpoint: string;
  readonly hasAuthHeadersProvider: boolean;
  private readonly getAuthHeaders?: SiteNoteClientConfig["getAuthHeaders"];
  private readonly credentials?: RequestCredentials;

  constructor(config: SiteNoteClientConfig) {
    this.endpoint = config.endpoint.replace(/\/+$/, "");
    this.getAuthHeaders = config.getAuthHeaders;
    this.hasAuthHeadersProvider = typeof config.getAuthHeaders === "function";
    this.credentials = config.credentials;
  }

  private async buildHeaders(extra?: HeadersInit, hasJsonBody = false): Promise<Headers> {
    const authHeaders = this.getAuthHeaders ? await this.getAuthHeaders() : {};
    const headers = new Headers(extra);
    if (!headers.has("accept")) {
      headers.set("accept", "application/json");
    }
    if (hasJsonBody && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    for (const [k, v] of Object.entries(authHeaders)) {
      if (v) headers.set(k, v);
    }
    return headers;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = await this.buildHeaders(init?.headers, Boolean(init?.body));
    const res = await fetch(`${this.endpoint}${path}`, {
      ...init,
      headers,
      ...(this.credentials ? { credentials: this.credentials } : {}),
    });

    if (res.status === 204) {
      return undefined as T;
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg =
        typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : `Request failed with status ${res.status}`;
      throw new Error(msg);
    }
    return data as T;
  }

  async listComments(filter: ListCommentsFilter = {}, signal?: AbortSignal): Promise<Comment[]> {
    const params = new URLSearchParams();
    if (filter.pagePath) params.set("pagePath", filter.pagePath);
    if (filter.pageUrl) params.set("pageUrl", filter.pageUrl);
    if (filter.status) params.set("status", filter.status);
    if (filter.since) params.set("since", filter.since);
    if (filter.before) params.set("before", filter.before);
    if (filter.limit) params.set("limit", String(filter.limit));
    const qs = params.toString();
    const res = await this.request<{ comments: Comment[] }>(`/comments${qs ? `?${qs}` : ""}`, {
      ...(signal ? { signal } : {}),
    });
    return res.comments;
  }

  async createComment(input: CreateCommentInput): Promise<Comment | { id: string; status: string }> {
    const res = await this.request<{ comment?: Comment; id?: string; status?: string }>("/comments", {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (res.comment) return res.comment;
    return { id: res.id ?? "", status: res.status ?? "open" };
  }

  async updateComment(id: string, patch: UpdateCommentInput): Promise<Comment | null> {
    const res = await this.request<{ comment?: Comment }>(`/comments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    return res.comment ?? null;
  }

  async addReply(
    id: string,
    input: CreateReplyInput,
  ): Promise<{ reply: CommentReply; comment?: Comment }> {
    return this.request<{ reply: CommentReply; comment?: Comment }>(
      `/comments/${encodeURIComponent(id)}/replies`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  }

  async deleteComment(id: string): Promise<void> {
    await this.request<void>(`/comments/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  /**
   * Connects to `GET /events` using authenticated `fetch` streaming so Bearer-protected
   * deployments receive live SSE updates (which native `EventSource` cannot authorize).
   */
  async subscribeWithFetch(
    pagePath: string,
    callbacks: {
      onOpen?: () => void;
      onEvent: (event: SiteNoteEvent) => void;
      onError?: () => void;
    },
    signal: AbortSignal,
  ): Promise<void> {
    const qs = new URLSearchParams({ pagePath });
    const headers = await this.buildHeaders({ accept: "text/event-stream" }, false);
    const res = await fetch(`${this.endpoint}/events?${qs.toString()}`, {
      method: "GET",
      headers,
      signal,
      ...(this.credentials ? { credentials: this.credentials } : {}),
    });
    if (!res.ok || !res.body) {
      callbacks.onError?.();
      throw new Error(`Event stream failed with status ${res.status}`);
    }

    callbacks.onOpen?.();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          throw new Error("SSE frame buffer exceeded safety limit");
        }

        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines = frame
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim());
          if (dataLines.length > 0) {
            try {
              callbacks.onEvent(JSON.parse(dataLines.join("\n")) as SiteNoteEvent);
            } catch {
              // Ignore malformed event JSON
            }
          }
          idx = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

export type UserProvider =
  | Partial<CommentAuthor>
  | (() => Partial<CommentAuthor> | null | undefined | Promise<Partial<CommentAuthor> | null | undefined>);
