import type {
  Comment,
  CommentAuthor,
  CommentReply,
  CreateCommentInput,
  CreateReplyInput,
  ListCommentsFilter,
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

export class SiteNoteClient {
  private readonly endpoint: string;
  private readonly getAuthHeaders?: SiteNoteClientConfig["getAuthHeaders"];
  private readonly credentials?: RequestCredentials;

  constructor(config: SiteNoteClientConfig) {
    this.endpoint = config.endpoint.replace(/\/+$/, "");
    this.getAuthHeaders = config.getAuthHeaders;
    this.credentials = config.credentials;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const authHeaders = this.getAuthHeaders ? await this.getAuthHeaders() : {};
    const headers = new Headers(init?.headers);
    headers.set("accept", "application/json");
    if (init?.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    for (const [k, v] of Object.entries(authHeaders)) {
      if (v) headers.set(k, v);
    }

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

  async listComments(filter: ListCommentsFilter = {}): Promise<Comment[]> {
    const params = new URLSearchParams();
    if (filter.pagePath) params.set("pagePath", filter.pagePath);
    if (filter.pageUrl) params.set("pageUrl", filter.pageUrl);
    if (filter.status) params.set("status", filter.status);
    if (filter.limit) params.set("limit", String(filter.limit));
    const qs = params.toString();
    const res = await this.request<{ comments: Comment[] }>(`/comments${qs ? `?${qs}` : ""}`);
    return res.comments;
  }

  async createComment(input: CreateCommentInput): Promise<Comment> {
    const res = await this.request<{ comment: Comment }>("/comments", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.comment;
  }

  async updateComment(id: string, patch: UpdateCommentInput): Promise<Comment> {
    const res = await this.request<{ comment: Comment }>(`/comments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    return res.comment;
  }

  async addReply(id: string, input: CreateReplyInput): Promise<{ reply: CommentReply; comment: Comment }> {
    return this.request<{ reply: CommentReply; comment: Comment }>(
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
}

export type UserProvider =
  | Partial<CommentAuthor>
  | (() => Partial<CommentAuthor> | null | undefined | Promise<Partial<CommentAuthor> | null | undefined>);
