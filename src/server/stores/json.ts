import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  Comment,
  CommentReply,
  CommentStore,
  ListCommentsFilter,
  UpdateCommentInput,
} from "../../core/index.js";

interface JsonStoreFile {
  version: 1;
  comments: Comment[];
}

export interface JsonFileStoreOptions {
  filePath: string;
}

/**
 * Simple atomic JSON-file store. Great for local development or inspecting comments
 * directly in an editor or from a coding agent with zero database tooling.
 */
export class JsonFileStore implements CommentStore {
  readonly name = "json";
  private readonly filePath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: JsonFileStoreOptions) {
    this.filePath = options.filePath;
    mkdirSync(dirname(this.filePath), { recursive: true });
    if (!existsSync(this.filePath)) {
      this.writeSync({ version: 1, comments: [] });
    }
  }

  private readSync(): JsonStoreFile {
    if (!existsSync(this.filePath)) {
      return { version: 1, comments: [] };
    }
    const raw = readFileSync(this.filePath, "utf8").trim();
    if (!raw) return { version: 1, comments: [] };
    const parsed = JSON.parse(raw) as JsonStoreFile;
    return {
      version: 1,
      comments: Array.isArray(parsed.comments) ? parsed.comments : [],
    };
  }

  private writeSync(data: JsonStoreFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.filePath);
  }

  private enqueue<T>(fn: () => T): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async list(filter: ListCommentsFilter = {}): Promise<Comment[]> {
    const { comments } = this.readSync();
    let result = comments.filter((c) => {
      if (filter.pagePath && c.pagePath !== filter.pagePath) return false;
      if (filter.pageUrl && c.pageUrl !== filter.pageUrl) return false;
      if (filter.status && filter.status !== "all" && c.status !== filter.status) return false;
      if (filter.since && c.createdAt <= filter.since) return false;
      return true;
    });
    result = result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (typeof filter.limit === "number" && filter.limit > 0) {
      result = result.slice(0, filter.limit);
    }
    return result;
  }

  async get(id: string): Promise<Comment | null> {
    const { comments } = this.readSync();
    return comments.find((c) => c.id === id) ?? null;
  }

  async create(comment: Comment): Promise<Comment> {
    return this.enqueue(() => {
      const data = this.readSync();
      data.comments.push(comment);
      this.writeSync(data);
      return comment;
    });
  }

  async update(id: string, patch: UpdateCommentInput): Promise<Comment | null> {
    return this.enqueue(() => {
      const data = this.readSync();
      const idx = data.comments.findIndex((c) => c.id === id);
      if (idx === -1) return null;

      const existing = data.comments[idx];
      const now = new Date().toISOString();
      const next: Comment = {
        ...existing,
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.metadata !== undefined
          ? { metadata: { ...(existing.metadata ?? {}), ...patch.metadata } }
          : {}),
        updatedAt: now,
      };

      if (patch.status === "resolved") {
        next.resolvedAt = now;
        if (patch.resolvedBy) {
          next.resolvedBy = patch.resolvedBy;
        }
      } else if (patch.status === "open") {
        delete next.resolvedAt;
        delete next.resolvedBy;
      }

      data.comments[idx] = next;
      this.writeSync(data);
      return next;
    });
  }

  async addReply(id: string, reply: CommentReply): Promise<Comment | null> {
    return this.enqueue(() => {
      const data = this.readSync();
      const idx = data.comments.findIndex((c) => c.id === id);
      if (idx === -1) return null;

      const existing = data.comments[idx];
      const next: Comment = {
        ...existing,
        replies: [...existing.replies, reply],
        updatedAt: new Date().toISOString(),
      };
      data.comments[idx] = next;
      this.writeSync(data);
      return next;
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.enqueue(() => {
      const data = this.readSync();
      const next = data.comments.filter((c) => c.id !== id);
      if (next.length === data.comments.length) return false;
      data.comments = next;
      this.writeSync(data);
      return true;
    });
  }
}
