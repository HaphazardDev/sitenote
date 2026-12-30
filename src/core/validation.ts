import {
  ATTACHMENT_LIMITS,
  type CommentAttachment,
  type CommentAuthor,
  type CommentStatus,
  type CommentTarget,
  type CreateCommentInput,
  type CreateReplyInput,
  type DiagnosticError,
  type ListCommentsFilter,
  type SourceHint,
  type UpdateCommentInput,
  SiteNoteValidationError,
} from "./types.js";

const MAX_BODY_LENGTH = 10_000;
const MAX_SNIPPET_LENGTH = 500;
const MAX_SELECTOR_LENGTH = 1_000;
const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const ALLOWED_DIAGNOSTIC_KINDS = new Set([
  "console.error",
  "window.error",
  "unhandledrejection",
  "fetch",
]);
const ALLOWED_FRAMEWORKS = new Set(["react", "vue", "svelte", "attribute"]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SENSITIVE_PARAM_RE =
  /^(?:sitenote|token|access_token|id_token|refresh_token|auth|authorization|key|api_key|apikey|secret|password|passwd|pwd|code|session|session_id|sid|sig|signature|jwt|state|nonce)$/i;

export function stripSensitiveUrlParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_PARAM_RE.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function normalizePagePath(pageUrl: string, explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    const trimmed = explicitPath.trim();
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }
  try {
    const parsed = new URL(pageUrl);
    return parsed.pathname || "/";
  } catch {
    const trimmed = pageUrl.trim();
    if (!trimmed) return "/";
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  }
}

export function truncate(value: string | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed;
}

export function normalizeGuestAuthor(raw?: Partial<CommentAuthor>): CommentAuthor {
  if (!raw || typeof raw !== "object") {
    return { kind: "anonymous" };
  }
  const name = truncate(raw.name, 120);
  const email = truncate(raw.email, 200);
  const avatarUrl = truncate(raw.avatarUrl, 500);
  if (name || email) {
    return {
      kind: "guest",
      ...(name ? { name } : {}),
      ...(email ? { email } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  }
  return { kind: "anonymous" };
}

function decodeBase64Prefix(base64: string, maxChars = 24): Uint8Array | null {
  if (base64.length === 0 || base64.length % 4 !== 0 || !BASE64_RE.test(base64)) {
    return null;
  }
  const sample = base64.slice(0, Math.min(base64.length, maxChars));
  try {
    if (typeof atob === "function") {
      const bin = atob(sample);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
  } catch {
    return null;
  }
  return null;
}

function matchesImageMagicBytes(mimeType: string, bytes: Uint8Array): boolean {
  if (mimeType === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === "image/gif") {
    return (
      bytes.length >= 6 &&
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    );
  }
  if (mimeType === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

function validateAttachments(raw: unknown): CommentAttachment[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new SiteNoteValidationError("attachments must be an array");
  }
  if (raw.length > ATTACHMENT_LIMITS.maxCount) {
    throw new SiteNoteValidationError(
      `At most ${ATTACHMENT_LIMITS.maxCount} attachments are allowed per comment`,
    );
  }

  const out: CommentAttachment[] = [];
  let totalDataUrlBytes = 0;

  for (const item of raw) {
    if (!item || typeof item !== "object") {
      throw new SiteNoteValidationError("Invalid attachment object");
    }
    const a = item as Record<string, unknown>;
    if (a.kind !== "image") {
      throw new SiteNoteValidationError("Only 'image' attachments are supported");
    }
    if (typeof a.mimeType !== "string" || !ALLOWED_IMAGE_MIMES.has(a.mimeType)) {
      throw new SiteNoteValidationError("Unsupported image attachment mimeType");
    }
    const prefix = `data:${a.mimeType};base64,`;
    if (typeof a.dataUrl !== "string" || !a.dataUrl.startsWith(prefix)) {
      throw new SiteNoteValidationError("Attachment dataUrl must match its base64 image mimeType");
    }
    if (a.dataUrl.length > ATTACHMENT_LIMITS.maxSingleDataUrlBytes) {
      throw new SiteNoteValidationError("Image attachment exceeds maximum single-attachment size");
    }
    totalDataUrlBytes += a.dataUrl.length;
    if (totalDataUrlBytes > ATTACHMENT_LIMITS.maxTotalDataUrlBytes) {
      throw new SiteNoteValidationError("Combined image attachments exceed total size budget");
    }

    const base64Body = a.dataUrl.slice(prefix.length);
    const headerBytes = decodeBase64Prefix(base64Body);
    if (!headerBytes || !matchesImageMagicBytes(a.mimeType, headerBytes)) {
      throw new SiteNoteValidationError(
        `Attachment payload is not valid ${a.mimeType} base64 image data`,
      );
    }

    const width =
      typeof a.width === "number" && Number.isFinite(a.width) && a.width > 0
        ? Math.round(a.width)
        : undefined;
    const height =
      typeof a.height === "number" && Number.isFinite(a.height) && a.height > 0
        ? Math.round(a.height)
        : undefined;
    if (
      (width && width > ATTACHMENT_LIMITS.maxDimension) ||
      (height && height > ATTACHMENT_LIMITS.maxDimension)
    ) {
      throw new SiteNoteValidationError(
        `Image dimensions exceed maximum of ${ATTACHMENT_LIMITS.maxDimension}px`,
      );
    }

    out.push({
      ...(typeof a.id === "string" && a.id.trim() ? { id: a.id.trim().slice(0, 64) } : {}),
      kind: "image",
      mimeType: a.mimeType as CommentAttachment["mimeType"],
      dataUrl: a.dataUrl,
      ...(typeof a.name === "string" ? { name: truncate(a.name, 120) } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function validateRecentErrors(raw: unknown): DiagnosticError[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DiagnosticError[] = [];
  for (const item of raw.slice(-10)) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const kind =
      typeof e.kind === "string" && ALLOWED_DIAGNOSTIC_KINDS.has(e.kind)
        ? (e.kind as DiagnosticError["kind"])
        : "console.error";
    const message = truncate(typeof e.message === "string" ? e.message : undefined, 400);
    if (!message) continue;
    out.push({
      kind,
      message,
      timestamp:
        typeof e.timestamp === "string" && e.timestamp.length <= 64
          ? e.timestamp
          : new Date().toISOString(),
      ...(typeof e.source === "string" ? { source: truncate(e.source, 200) } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function validateTarget(raw: unknown): CommentTarget {
  if (!raw || typeof raw !== "object") {
    throw new SiteNoteValidationError("target is required");
  }
  const t = raw as Record<string, unknown>;
  if (t.mode === "page") {
    const scroll = t.scrollPosition as Record<string, unknown> | undefined;
    return {
      mode: "page",
      ...(scroll && typeof scroll.x === "number" && typeof scroll.y === "number"
        ? { scrollPosition: { x: scroll.x, y: scroll.y } }
        : {}),
    };
  }
  if (t.mode === "element") {
    if (typeof t.selector !== "string" || !t.selector.trim()) {
      throw new SiteNoteValidationError("element target requires a non-empty selector");
    }
    if (typeof t.tagName !== "string" || !t.tagName.trim()) {
      throw new SiteNoteValidationError("element target requires a tagName");
    }
    const fallbackSelectors = Array.isArray(t.fallbackSelectors)
      ? t.fallbackSelectors
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .slice(0, 5)
          .map((s) => s.slice(0, MAX_SELECTOR_LENGTH))
      : undefined;

    const bb = t.boundingBox as Record<string, unknown> | undefined;
    const boundingBox =
      bb &&
      typeof bb.x === "number" &&
      typeof bb.y === "number" &&
      typeof bb.width === "number" &&
      typeof bb.height === "number"
        ? { x: bb.x, y: bb.y, width: bb.width, height: bb.height }
        : undefined;

    const rel = t.relativePosition as Record<string, unknown> | undefined;
    const relativePosition =
      rel && typeof rel.xRatio === "number" && typeof rel.yRatio === "number"
        ? {
            xRatio: Math.max(0, Math.min(1, rel.xRatio)),
            yRatio: Math.max(0, Math.min(1, rel.yRatio)),
          }
        : undefined;

    const sh = t.sourceHint as Record<string, unknown> | undefined;
    let sourceHint: SourceHint | undefined;
    if (sh && typeof sh === "object") {
      const candidate: SourceHint = {
        ...(typeof sh.component === "string" ? { component: truncate(sh.component, 120) } : {}),
        ...(typeof sh.file === "string" ? { file: truncate(sh.file, 300) } : {}),
        ...(typeof sh.line === "number" && Number.isFinite(sh.line) ? { line: sh.line } : {}),
        ...(typeof sh.framework === "string" && ALLOWED_FRAMEWORKS.has(sh.framework)
          ? { framework: sh.framework as SourceHint["framework"] }
          : {}),
      };
      if (candidate.component || candidate.file) {
        sourceHint = candidate;
      }
    }

    return {
      mode: "element",
      selector: t.selector.trim().slice(0, MAX_SELECTOR_LENGTH),
      ...(fallbackSelectors?.length ? { fallbackSelectors } : {}),
      tagName: t.tagName.trim().toLowerCase().slice(0, 64),
      ...(typeof t.textSnippet === "string" ? { textSnippet: truncate(t.textSnippet, 200) } : {}),
      ...(typeof t.ariaLabel === "string" ? { ariaLabel: truncate(t.ariaLabel, 200) } : {}),
      ...(typeof t.role === "string" ? { role: truncate(t.role, 80) } : {}),
      ...(typeof t.dataTestId === "string" ? { dataTestId: truncate(t.dataTestId, 160) } : {}),
      ...(typeof t.outerHtmlSnippet === "string"
        ? { outerHtmlSnippet: truncate(t.outerHtmlSnippet, MAX_SNIPPET_LENGTH) }
        : {}),
      ...(boundingBox ? { boundingBox } : {}),
      ...(relativePosition ? { relativePosition } : {}),
      ...(sourceHint ? { sourceHint } : {}),
    };
  }
  throw new SiteNoteValidationError("target.mode must be 'page' or 'element'");
}

export function validateCreateCommentInput(raw: unknown): CreateCommentInput {
  if (!raw || typeof raw !== "object") {
    throw new SiteNoteValidationError("Request body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pageUrl !== "string" || !obj.pageUrl.trim()) {
    throw new SiteNoteValidationError("pageUrl is required");
  }
  if (typeof obj.body !== "string" || !obj.body.trim()) {
    throw new SiteNoteValidationError("body is required");
  }
  const body = obj.body.trim();
  if (body.length > MAX_BODY_LENGTH) {
    throw new SiteNoteValidationError(`body exceeds maximum length of ${MAX_BODY_LENGTH}`);
  }

  const target = validateTarget(obj.target);
  const attachments = validateAttachments(obj.attachments);
  const pageUrl = obj.pageUrl.trim().slice(0, 2048);
  const pagePath = normalizePagePath(
    pageUrl,
    typeof obj.pagePath === "string" ? obj.pagePath : undefined,
  );

  const env = obj.environment as Record<string, unknown> | undefined;
  let environment: CreateCommentInput["environment"];
  if (env && typeof env === "object") {
    const vp = env.viewport as Record<string, unknown> | undefined;
    const width = vp && typeof vp.width === "number" ? vp.width : 0;
    const height = vp && typeof vp.height === "number" ? vp.height : 0;
    const deviceType =
      env.deviceType === "mobile" || env.deviceType === "tablet" || env.deviceType === "desktop"
        ? env.deviceType
        : width > 0 && width < 640
          ? "mobile"
          : width >= 640 && width < 1024
            ? "tablet"
            : "desktop";
    const recentErrors = validateRecentErrors(env.recentErrors);
    environment = {
      url: typeof env.url === "string" ? env.url.slice(0, 2048) : pageUrl,
      viewport: { width, height },
      deviceType,
      ...(typeof env.userAgent === "string" ? { userAgent: env.userAgent.slice(0, 500) } : {}),
      ...(recentErrors ? { recentErrors } : {}),
    };
  }

  return {
    pageUrl,
    pagePath,
    ...(typeof obj.pageTitle === "string" ? { pageTitle: truncate(obj.pageTitle, 200) } : {}),
    target,
    body,
    ...(obj.author && typeof obj.author === "object"
      ? { author: obj.author as Partial<CommentAuthor> }
      : {}),
    ...(environment ? { environment } : {}),
    ...(attachments ? { attachments } : {}),
    ...(obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
      ? { metadata: obj.metadata as Record<string, unknown> }
      : {}),
  };
}

export function validateUpdateCommentInput(raw: unknown): UpdateCommentInput {
  if (!raw || typeof raw !== "object") {
    throw new SiteNoteValidationError("Request body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const patch: UpdateCommentInput = {};

  if (obj.status !== undefined) {
    if (obj.status !== "open" && obj.status !== "resolved") {
      throw new SiteNoteValidationError("status must be 'open' or 'resolved'");
    }
    patch.status = obj.status as CommentStatus;
  }

  if (obj.body !== undefined) {
    if (typeof obj.body !== "string" || !obj.body.trim()) {
      throw new SiteNoteValidationError("body must be a non-empty string");
    }
    if (obj.body.trim().length > MAX_BODY_LENGTH) {
      throw new SiteNoteValidationError(`body exceeds maximum length of ${MAX_BODY_LENGTH}`);
    }
    patch.body = obj.body.trim();
  }

  if (obj.metadata !== undefined) {
    if (!obj.metadata || typeof obj.metadata !== "object" || Array.isArray(obj.metadata)) {
      throw new SiteNoteValidationError("metadata must be an object");
    }
    patch.metadata = obj.metadata as Record<string, unknown>;
  }

  if (Object.keys(patch).length === 0) {
    throw new SiteNoteValidationError("At least one updatable field (status, body, metadata) is required");
  }

  return patch;
}

export function validateCreateReplyInput(raw: unknown): CreateReplyInput {
  if (!raw || typeof raw !== "object") {
    throw new SiteNoteValidationError("Request body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.body !== "string" || !obj.body.trim()) {
    throw new SiteNoteValidationError("reply body is required");
  }
  const body = obj.body.trim();
  if (body.length > MAX_BODY_LENGTH) {
    throw new SiteNoteValidationError(`reply body exceeds maximum length of ${MAX_BODY_LENGTH}`);
  }
  return {
    body,
    ...(obj.author && typeof obj.author === "object"
      ? { author: obj.author as Partial<CommentAuthor> }
      : {}),
  };
}

export function validateListCommentsFilter(
  params: URLSearchParams,
  defaultLimit = 100,
): ListCommentsFilter {
  const statusParam = params.get("status");
  if (
    statusParam !== null &&
    statusParam !== "open" &&
    statusParam !== "resolved" &&
    statusParam !== "all"
  ) {
    throw new SiteNoteValidationError("status must be 'open', 'resolved', or 'all'");
  }

  const limitParam = params.get("limit");
  let limit = defaultLimit;
  if (limitParam !== null) {
    if (!/^\d+$/.test(limitParam)) {
      throw new SiteNoteValidationError("limit must be a positive integer between 1 and 500");
    }
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      throw new SiteNoteValidationError("limit must be a positive integer between 1 and 500");
    }
    limit = parsed;
  }

  const pagePathParam = params.get("pagePath") ?? undefined;
  const pageUrlParam = params.get("pageUrl") ?? undefined;
  const sinceParam = params.get("since") ?? undefined;
  const beforeParam = params.get("before") ?? undefined;

  return {
    ...(pagePathParam ? { pagePath: normalizePagePath(pagePathParam, pagePathParam) } : {}),
    ...(pageUrlParam ? { pageUrl: pageUrlParam } : {}),
    ...(statusParam ? { status: statusParam } : {}),
    ...(sinceParam ? { since: sinceParam } : {}),
    ...(beforeParam ? { before: beforeParam } : {}),
    limit,
  };
}
