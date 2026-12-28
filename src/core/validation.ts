import {
  type CommentAuthor,
  type CommentStatus,
  type CommentTarget,
  type CreateCommentInput,
  type CreateReplyInput,
  type UpdateCommentInput,
  SiteNoteValidationError,
} from "./types.js";

const MAX_BODY_LENGTH = 10_000;
const MAX_SNIPPET_LENGTH = 500;
const MAX_SELECTOR_LENGTH = 1_000;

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
    const sourceHint =
      sh && typeof sh === "object"
        ? {
            ...(typeof sh.component === "string" ? { component: truncate(sh.component, 120) } : {}),
            ...(typeof sh.file === "string" ? { file: truncate(sh.file, 300) } : {}),
            ...(typeof sh.line === "number" ? { line: sh.line } : {}),
          }
        : undefined;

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
      ...(sourceHint && Object.keys(sourceHint).length > 0 ? { sourceHint } : {}),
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
    environment = {
      url: typeof env.url === "string" ? env.url.slice(0, 2048) : pageUrl,
      viewport: { width, height },
      deviceType,
      ...(typeof env.userAgent === "string" ? { userAgent: env.userAgent.slice(0, 500) } : {}),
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
