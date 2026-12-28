import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Comment,
  CommentAuthor,
  CommentReply,
  CommentStore,
  ListCommentsFilter,
  SiteNoteEvent,
  UpdateCommentInput,
} from "../core/index.js";
import { JsonFileStore, SqliteStore } from "../server/index.js";

export interface SourceOptions {
  endpoint?: string;
  db?: string;
  json?: string;
  token?: string;
  cwd?: string;
}

export interface CommentSource {
  readonly description: string;
  list(filter?: ListCommentsFilter): Promise<Comment[]>;
  getByIdOrPrefix(idOrPrefix: string): Promise<Comment | null>;
  reply(id: string, body: string, authorName?: string): Promise<Comment | null>;
  updateStatus(id: string, status: "open" | "resolved", authorName?: string): Promise<Comment | null>;
  subscribe?(
    filter: { pagePath?: string },
    onEvent: (event: SiteNoteEvent) => void,
    signal: AbortSignal,
  ): Promise<void>;
  close?(): Promise<void> | void;
}

function discoverLocalDataFile(startDir: string): { kind: "sqlite" | "json"; path: string } | null {
  let current = resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const dbCandidate = join(current, ".sitenote", "comments.db");
    if (existsSync(dbCandidate)) return { kind: "sqlite", path: dbCandidate };
    const jsonCandidate = join(current, ".sitenote", "comments.json");
    if (existsSync(jsonCandidate)) return { kind: "json", path: jsonCandidate };
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function makeAgentAuthor(name?: string): CommentAuthor {
  return {
    kind: "guest",
    name: name || process.env.SITENOTE_AGENT_NAME || "Agent",
  };
}

class LocalStoreSource implements CommentSource {
  readonly description: string;
  constructor(
    private readonly store: CommentStore,
    filePath: string,
  ) {
    this.description = `${store.name}:${filePath}`;
  }

  list(filter?: ListCommentsFilter): Promise<Comment[]> {
    return this.store.list(filter);
  }

  async getByIdOrPrefix(idOrPrefix: string): Promise<Comment | null> {
    const exact = await this.store.get(idOrPrefix);
    if (exact) return exact;
    const all = await this.store.list({ status: "all" });
    const matches = all.filter((c) => c.id.startsWith(idOrPrefix));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous comment ID prefix "${idOrPrefix}" (${matches.length} matches). Provide more characters.`,
      );
    }
    return null;
  }

  async reply(id: string, body: string, authorName?: string): Promise<Comment | null> {
    const reply: CommentReply = {
      id: randomUUID(),
      body: body.trim(),
      author: makeAgentAuthor(authorName),
      createdAt: new Date().toISOString(),
    };
    return this.store.addReply(id, reply);
  }

  updateStatus(
    id: string,
    status: "open" | "resolved",
    authorName?: string,
  ): Promise<Comment | null> {
    const patch: UpdateCommentInput = {
      status,
      ...(status === "resolved" ? { resolvedBy: makeAgentAuthor(authorName) } : {}),
    };
    return this.store.update(id, patch);
  }

  close(): Promise<void> | void {
    return this.store.close?.();
  }
}

class HttpEndpointSource implements CommentSource {
  readonly description: string;
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(endpoint: string, token?: string) {
    this.baseUrl = endpoint.replace(/\/+$/, "");
    this.token = token;
    this.description = `http:${this.baseUrl}`;
  }

  private headers(): Record<string, string> {
    return {
      accept: "application/json",
      "content-type": "application/json",
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init?.headers as Record<string, string> | undefined) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = (data as { error?: string }).error ?? `HTTP ${res.status}`;
      throw new Error(err);
    }
    return data as T;
  }

  async list(filter: ListCommentsFilter = {}): Promise<Comment[]> {
    const qs = new URLSearchParams();
    if (filter.pagePath) qs.set("pagePath", filter.pagePath);
    if (filter.pageUrl) qs.set("pageUrl", filter.pageUrl);
    if (filter.status) qs.set("status", filter.status);
    if (filter.since) qs.set("since", filter.since);
    if (filter.limit) qs.set("limit", String(filter.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await this.request<{ comments: Comment[] }>(`/comments${suffix}`);
    return res.comments;
  }

  async getByIdOrPrefix(idOrPrefix: string): Promise<Comment | null> {
    const all = await this.list({ status: "all" });
    const exact = all.find((c) => c.id === idOrPrefix);
    if (exact) return exact;
    const matches = all.filter((c) => c.id.startsWith(idOrPrefix));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`Ambiguous comment ID prefix "${idOrPrefix}" (${matches.length} matches).`);
    }
    return null;
  }

  async reply(id: string, body: string, authorName?: string): Promise<Comment | null> {
    const res = await this.request<{ comment: Comment }>(
      `/comments/${encodeURIComponent(id)}/replies`,
      {
        method: "POST",
        body: JSON.stringify({ body: body.trim(), author: makeAgentAuthor(authorName) }),
      },
    );
    return res.comment;
  }

  async updateStatus(id: string, status: "open" | "resolved"): Promise<Comment | null> {
    const res = await this.request<{ comment: Comment }>(`/comments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    });
    return res.comment;
  }

  async subscribe(
    filter: { pagePath?: string },
    onEvent: (event: SiteNoteEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const qs = new URLSearchParams();
    if (filter.pagePath) qs.set("pagePath", filter.pagePath);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";

    const res = await fetch(`${this.baseUrl}/events${suffix}`, {
      headers: {
        accept: "text/event-stream",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE subscription failed with HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let splitIdx = buffer.indexOf("\n\n");
        while (splitIdx !== -1) {
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          const dataLines = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());
          if (dataLines.length > 0) {
            try {
              onEvent(JSON.parse(dataLines.join("\n")) as SiteNoteEvent);
            } catch {
              // Ignore malformed SSE event
            }
          }
          splitIdx = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

export function openCommentSource(options: SourceOptions): CommentSource {
  const endpoint = options.endpoint ?? process.env.SITENOTE_ENDPOINT;
  if (endpoint) {
    return new HttpEndpointSource(endpoint, options.token ?? process.env.SITENOTE_TOKEN);
  }
  if (options.db) {
    const path = resolve(options.db);
    return new LocalStoreSource(new SqliteStore({ filePath: path }), path);
  }
  if (options.json) {
    const path = resolve(options.json);
    return new LocalStoreSource(new JsonFileStore({ filePath: path }), path);
  }

  const discovered = discoverLocalDataFile(options.cwd ?? process.cwd());
  if (discovered) {
    const store =
      discovered.kind === "sqlite"
        ? new SqliteStore({ filePath: discovered.path })
        : new JsonFileStore({ filePath: discovered.path });
    return new LocalStoreSource(store, discovered.path);
  }

  const fallback = resolve(options.cwd ?? process.cwd(), ".sitenote", "comments.db");
  return new LocalStoreSource(new SqliteStore({ filePath: fallback }), fallback);
}
