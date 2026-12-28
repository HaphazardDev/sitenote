export type CommentStatus = "open" | "resolved";

export type AuthorKind = "authenticated" | "guest" | "anonymous";

export type DeviceType = "desktop" | "tablet" | "mobile";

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

export interface ClientContext {
  url: string;
  viewport: {
    width: number;
    height: number;
  };
  deviceType: DeviceType;
  userAgent?: string;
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
}

/**
 * Storage contract implemented by SqliteStore, JsonFileStore, or custom host-app databases.
 */
export interface CommentStore {
  readonly name: string;
  list(filter?: ListCommentsFilter): Promise<Comment[]>;
  get(id: string): Promise<Comment | null>;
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

/**
 * Extensible lifecycle hooks for pushing comments to AI agents, webhooks, MCP bridges, Slack, etc.
 */
export interface CommentHook {
  readonly name: string;
  onCommentCreated?(comment: Comment): Promise<void> | void;
  onCommentUpdated?(comment: Comment): Promise<void> | void;
  onReplyAdded?(comment: Comment, reply: CommentReply): Promise<void> | void;
  onCommentDeleted?(id: string): Promise<void> | void;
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
