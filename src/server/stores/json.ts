import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
  /** Max time in ms to wait for interprocess lockfile before failing (default: 5000). */
  lockTimeoutMs?: number;
  /** Consider an unrefreshed lockfile stale after this duration in ms (default: 15000). */
  staleLockMs?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomic JSON-file store protected by an interprocess lockfile so concurrent
 * server and CLI processes do not overwrite each other's writes.
 */
export class JsonFileStore implements CommentStore {
  readonly name = "json";
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: JsonFileStoreOptions) {
    this.filePath = options.filePath;
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.staleLockMs = options.staleLockMs ?? 15_000;
    mkdirSync(dirname(this.filePath), { recursive: true });
    if (!existsSync(this.filePath)) {
      this.initializeFileSync();
    }
  }

  private initializeFileSync(): void {
    // Use exclusive file creation so concurrent initializers never clobber an existing store
    try {
      const fd = openSync(this.filePath, "wx");
      try {
        writeFileSync(fd, `${JSON.stringify({ version: 1, comments: [] }, null, 2)}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
    }
  }

  private async acquireFileLock(): Promise<() => void> {
    mkdirSync(dirname(this.lockPath), { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;

    while (true) {
      try {
        const fd = openSync(this.lockPath, "wx");
        try {
          writeFileSync(fd, `${process.pid}:${Date.now()}\n`, "utf8");
        } finally {
          closeSync(fd);
        }
        return () => {
          try {
            unlinkSync(this.lockPath);
          } catch {
            // Lock already removed
          }
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          throw err;
        }
        try {
          const stat = statSync(this.lockPath);
          if (Date.now() - stat.mtimeMs > this.staleLockMs) {
            unlinkSync(this.lockPath);
            continue;
          }
        } catch {
          // Lock vanished between checks; retry immediately
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for JSON store lock (${this.lockPath})`);
        }
        await sleepMs(15 + Math.floor(Math.random() * 25));
      }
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
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.filePath);
  }

  private withWriteLock<T>(fn: () => T): Promise<T> {
    const run = this.writeQueue.then(async () => {
      const release = await this.acquireFileLock();
      try {
        return fn();
      } finally {
        release();
      }
    });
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
      if (filter.before && c.createdAt >= filter.before) return false;
      return true;
    });
    result = result.sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    if (typeof filter.limit === "number" && filter.limit > 0) {
      result = result.slice(0, filter.limit);
    }
    return result;
  }

  async get(id: string): Promise<Comment | null> {
    const { comments } = this.readSync();
    return comments.find((c) => c.id === id) ?? null;
  }

  async findByPrefix(prefix: string, limit = 5): Promise<Comment[]> {
    const { comments } = this.readSync();
    return comments.filter((c) => c.id.startsWith(prefix)).slice(0, limit);
  }

  async create(comment: Comment): Promise<Comment> {
    return this.withWriteLock(() => {
      const data = this.readSync();
      data.comments.push(comment);
      this.writeSync(data);
      return comment;
    });
  }

  async update(id: string, patch: UpdateCommentInput): Promise<Comment | null> {
    return this.withWriteLock(() => {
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
    return this.withWriteLock(() => {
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
    return this.withWriteLock(() => {
      const data = this.readSync();
      const next = data.comments.filter((c) => c.id !== id);
      if (next.length === data.comments.length) return false;
      data.comments = next;
      this.writeSync(data);
      return true;
    });
  }
}
