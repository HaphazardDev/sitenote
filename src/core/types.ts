export type CommentStatus = "open" | "resolved";

export type AuthorKind = "authenticated" | "guest" | "anonymous";

export type DeviceType = "desktop" | "tablet" | "mobile";

export const ATTACHMENT_LIMITS = {
  maxCount: 2,
  maxSingleDataUrlBytes: 240_000,
  maxTotalDataUrlBytes: 440_000,
  maxDimension: 4096,
} as const;

export interface CommentAuthor {
  kind: AuthorKind;
  id?: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RelativePosition {
  /** Normalized 0..1 horizontal offset within target element */
  xRatio: number;
  /** Normalized 0..1 vertical offset within target element */
  yRatio: number;
}

export interface SourceHint {
  component?: string;
  file?: string;
  line?: number;
  framework?: "react" | "vue" | "svelte" | "attribute";
}

export interface ElementTarget {
  mode: "element";
  /** Primary CSS selector designed to be resilient across minor DOM edits */
  selector: string;
  /** Additional selectors (e.g. nth-child path) for fallback resolution */
  fallbackSelectors?: string[];
  tagName: string;
  /** Trimmed visible text content inside the element (truncated) */
  textSnippet?: string;
  ariaLabel?: string;
  role?: string;
  dataTestId?: string;
  /** Truncated opening HTML tag / snippet to help AI agents locate source code */
  outerHtmlSnippet?: string;
  boundingBox?: BoundingBox;
  relativePosition?: RelativePosition;
  sourceHint?: SourceHint;
}

export interface PageTarget {
  mode: "page";
  scrollPosition?: {
    x: number;
    y: number;
  };
}

export type CommentTarget = ElementTarget | PageTarget;

export interface DiagnosticError {
  kind: "console.error" | "window.error" | "unhandledrejection" | "fetch";
  message: string;
  timestamp: string;
  source?: string;
}

export interface CommentAttachment {
  id?: string;
  kind: "image";
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  /** Data URL (data:image/...;base64,...) */
  dataUrl: string;
  name?: string;
  width?: number;
  height?: number;
}

export interface ClientContext {
  url: string;
  viewport: {
    width: number;
    height: number;
  };
  deviceType: DeviceType;
  userAgent?: string;
  recentErrors?: DiagnosticError[];
}

export interface CommentReply {
  id: string;
  body: string;
  author: CommentAuthor;
  createdAt: string;
}

export interface Comment {
  id: string;
  /** Full page URL where the comment was created */
  pageUrl: string;
  /** Normalized path key (e.g. "/pricing") for matching across hosts */
  pagePath: string;
  pageTitle?: string;
  target: CommentTarget;
  body: string;
  status: CommentStatus;
  author: CommentAuthor;
  environment?: ClientContext;
  attachments?: CommentAttachment[];
  replies: CommentReply[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolvedBy?: CommentAuthor;
}

export interface CreateCommentInput {
  pageUrl: string;
  pagePath?: string;
  pageTitle?: string;
  target: CommentTarget;
  body: string;
  /** Optional client-supplied guest/display author; verified server auth takes precedence */
  author?: Partial<CommentAuthor>;
  environment?: ClientContext;
  attachments?: CommentAttachment[];
  metadata?: Record<string, unknown>;
}

export interface UpdateCommentInput {
  status?: CommentStatus;
  body?: string;
  metadata?: Record<string, unknown>;
  resolvedBy?: CommentAuthor;
}

export interface CreateReplyInput {
  body: string;
  author?: Partial<CommentAuthor>;
}

export interface ListCommentsFilter {
  pagePath?: string;
  pageUrl?: string;
  status?: CommentStatus | "all";
  limit?: number;
  since?: string;
  /** Cursor pagination: return comments created strictly before this ISO timestamp */
  before?: string;
}

export type SiteNoteEvent =
  | { type: "comment.created"; timestamp: string; comment: Comment }
  | { type: "comment.updated"; timestamp: string; comment: Comment }
  | { type: "comment.replied"; timestamp: string; comment: Comment; reply: CommentReply }
  | { type: "comment.deleted"; timestamp: string; id: string; pagePath?: string };

/**
 * Storage contract implemented by SqliteStore, JsonFileStore, or custom host-app databases.
 */
export interface CommentStore {
  readonly name: string;
  list(filter?: ListCommentsFilter): Promise<Comment[]>;
  get(id: string): Promise<Comment | null>;
  findByPrefix?(prefix: string, limit?: number): Promise<Comment[]>;
  create(comment: Comment): Promise<Comment>;
  update(id: string, patch: UpdateCommentInput): Promise<Comment | null>;
  addReply(id: string, reply: CommentReply): Promise<Comment | null>;
  delete(id: string): Promise<boolean>;
  close?(): Promise<void> | void;
}

/**
 * Result of resolving optional authentication on an incoming HTTP request.
 */
export interface AuthResult {
  authenticated: boolean;
  author?: CommentAuthor;
}

/**
 * Pluggable auth resolver. Return `{ authenticated: true, author }` when credentials
 * are verified, `{ authenticated: false }` for unauthenticated requests, or throw a
 * `SiteNoteAuthError` to reject invalid credentials explicitly.
 */
export type AuthResolver = (request: Request) => Promise<AuthResult> | AuthResult;

export type AuthorizationAction =
  | "read"
  | "create"
  | "reply"
  | "resolve"
  | "edit"
  | "delete";

export interface AuthorizationContext {
  action: AuthorizationAction;
  authenticated: boolean;
  author?: CommentAuthor;
  comment?: Comment;
  request: Request;
}

/**
 * Pluggable authorization policy controlling who may read, create, reply, resolve, edit, or delete comments.
 */
export type Authorizer = (ctx: AuthorizationContext) => Promise<boolean> | boolean;

/**
 * Extensible lifecycle hooks for pushing comments to AI agents, webhooks, MCP bridges, Slack, etc.
 */
export interface CommentHook {
  readonly name: string;
  onCommentCreated?(comment: Comment): Promise<void> | void;
  onCommentUpdated?(comment: Comment): Promise<void> | void;
  onReplyAdded?(comment: Comment, reply: CommentReply): Promise<void> | void;
  onCommentDeleted?(id: string, pagePath?: string): Promise<void> | void;
}

export class SiteNoteValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "SiteNoteValidationError";
  }
}

export class SiteNoteAuthError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = "SiteNoteAuthError";
    this.statusCode = statusCode;
  }
}

export class SiteNoteForbiddenError extends Error {
  readonly statusCode = 403;
  constructor(message = "Forbidden") {
    super(message);
    this.name = "SiteNoteForbiddenError";
  }
}

export class SiteNotePayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor(message = "Request payload too large") {
    super(message);
    this.name = "SiteNotePayloadTooLargeError";
  }
}

export class SiteNoteUnsupportedMediaTypeError extends Error {
  readonly statusCode = 415;
  constructor(message = "Content-Type must be application/json") {
    super(message);
    this.name = "SiteNoteUnsupportedMediaTypeError";
  }
}

export class SiteNoteRateLimitError extends Error {
  readonly statusCode = 429;
  readonly retryAfterSeconds: number;
  constructor(message = "Too many requests", retryAfterSeconds = 60) {
    super(message);
    this.name = "SiteNoteRateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class SiteNoteServiceUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(message = "Service temporarily unavailable") {
    super(message);
    this.name = "SiteNoteServiceUnavailableError";
  }
}
