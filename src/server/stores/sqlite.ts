import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  Comment,
  CommentReply,
  CommentStore,
  ListCommentsFilter,
  UpdateCommentInput,
} from "../../core/index.js";

export interface SqliteStoreOptions {
  filePath: string;
}

export class SqliteStore implements CommentStore {
  readonly name = "sqlite";
  private readonly db: DatabaseSync;

  constructor(options: SqliteStoreOptions) {
    if (options.filePath !== ":memory:") {
      mkdirSync(dirname(options.filePath), { recursive: true });
    }
    this.db = new DatabaseSync(options.filePath);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        page_url TEXT NOT NULL,
        page_path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_comments_page_path ON comments(page_path);
      CREATE INDEX IF NOT EXISTS idx_comments_status ON comments(status);
      CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments(created_at);
    `);
  }

  async list(filter: ListCommentsFilter = {}): Promise<Comment[]> {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.pagePath) {
      clauses.push("page_path = ?");
      params.push(filter.pagePath);
    }
    if (filter.pageUrl) {
      clauses.push("page_url = ?");
      params.push(filter.pageUrl);
    }
    if (filter.status && filter.status !== "all") {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.since) {
      clauses.push("created_at > ?");
      params.push(filter.since);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql =
      typeof filter.limit === "number" && filter.limit > 0 ? "LIMIT ?" : "";
    if (limitSql) {
      params.push(filter.limit as number);
    }

    const stmt = this.db.prepare(
      `SELECT data FROM comments ${where} ORDER BY created_at DESC ${limitSql}`,
    );
    const rows = stmt.all(...params) as Array<{ data: string }>;
    return rows.map((row) => JSON.parse(row.data) as Comment);
  }

  async get(id: string): Promise<Comment | null> {
    const stmt = this.db.prepare("SELECT data FROM comments WHERE id = ?");
    const row = stmt.get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as Comment) : null;
  }

  async create(comment: Comment): Promise<Comment> {
    const stmt = this.db.prepare(`
      INSERT INTO comments (id, page_url, page_path, status, created_at, updated_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      comment.id,
      comment.pageUrl,
      comment.pagePath,
      comment.status,
      comment.createdAt,
      comment.updatedAt,
      JSON.stringify(comment),
    );
    return comment;
  }

  async update(id: string, patch: UpdateCommentInput): Promise<Comment | null> {
    const existing = await this.get(id);
    if (!existing) return null;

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

    const stmt = this.db.prepare(`
      UPDATE comments
      SET status = ?, updated_at = ?, data = ?
      WHERE id = ?
    `);
    stmt.run(next.status, next.updatedAt, JSON.stringify(next), id);
    return next;
  }

  async addReply(id: string, reply: CommentReply): Promise<Comment | null> {
    const existing = await this.get(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const next: Comment = {
      ...existing,
      replies: [...existing.replies, reply],
      updatedAt: now,
    };

    const stmt = this.db.prepare(`
      UPDATE comments
      SET updated_at = ?, data = ?
      WHERE id = ?
    `);
    stmt.run(next.updatedAt, JSON.stringify(next), id);
    return next;
  }

  async delete(id: string): Promise<boolean> {
    const stmt = this.db.prepare("DELETE FROM comments WHERE id = ?");
    const result = stmt.run(id);
    return Number(result.changes) > 0;
  }

  close(): void {
    this.db.close();
  }
}
