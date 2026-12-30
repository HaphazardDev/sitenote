import {
  ATTACHMENT_LIMITS,
  type CommentAttachment,
  type DiagnosticError,
} from "../core/index.js";

const MAX_RECENT_ERRORS = 6;
const recentErrors: DiagnosticError[] = [];
let refCount = 0;
let origConsoleError: typeof console.error | null = null;
let onWindowError: ((event: ErrorEvent) => void) | null = null;
let onUnhandledRejection: ((event: PromiseRejectionEvent) => void) | null = null;

function pushError(entry: DiagnosticError): void {
  recentErrors.push(entry);
  if (recentErrors.length > MAX_RECENT_ERRORS) {
    recentErrors.shift();
  }
}

function stringifyArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/**
 * Reference-counted opt-in diagnostics capture. Call `releaseDiagnostics()` when
 * the widget unmounts so global hooks and console wrappers are cleanly restored.
 */
export function acquireDiagnostics(): void {
  if (typeof window === "undefined") return;
  refCount += 1;
  if (refCount > 1) return;

  origConsoleError = console.error;
  const boundOrig = origConsoleError.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      const msg = args.map(stringifyArg).join(" ").trim();
      if (msg && !msg.startsWith("[sitenote]")) {
        pushError({
          kind: "console.error",
          message: msg.slice(0, 360),
          timestamp: new Date().toISOString(),
        });
      }
    } catch {
      // Never interfere with host logging
    }
    boundOrig(...args);
  };

  onWindowError = (event: ErrorEvent) => {
    const message =
      event.message || (event.error instanceof Error ? event.error.message : "Script error");
    const source = event.filename
      ? `${event.filename}${event.lineno ? `:${event.lineno}` : ""}`
      : undefined;
    pushError({
      kind: "window.error",
      message: message.slice(0, 360),
      timestamp: new Date().toISOString(),
      ...(source ? { source: source.slice(0, 180) } : {}),
    });
  };

  onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const message = stringifyArg(event.reason) || "Unhandled promise rejection";
    pushError({
      kind: "unhandledrejection",
      message: message.slice(0, 360),
      timestamp: new Date().toISOString(),
    });
  };

  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
}

export function releaseDiagnostics(): void {
  if (typeof window === "undefined" || refCount === 0) return;
  refCount -= 1;
  if (refCount > 0) return;

  if (origConsoleError) {
    console.error = origConsoleError;
    origConsoleError = null;
  }
  if (onWindowError) {
    window.removeEventListener("error", onWindowError);
    onWindowError = null;
  }
  if (onUnhandledRejection) {
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    onUnhandledRejection = null;
  }
  recentErrors.length = 0;
}

export function clearRecentDiagnostics(): void {
  recentErrors.length = 0;
}

export function getRecentDiagnostics(): DiagnosticError[] {
  return recentErrors.slice();
}

/**
 * Iteratively resizes and compresses an image attachment so it always fits within
 * the shared `ATTACHMENT_LIMITS` budget and remaining per-comment byte budget.
 */
export async function compressImageAttachment(
  file: Blob,
  name?: string,
  maxBytes: number = ATTACHMENT_LIMITS.maxSingleDataUrlBytes,
): Promise<CommentAttachment> {
  const budget = Math.min(maxBytes, ATTACHMENT_LIMITS.maxSingleDataUrlBytes);
  if (budget < 8_000) {
    throw new Error("Insufficient attachment budget remaining for another image");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image attachment"));
      el.src = objectUrl;
    });

    const naturalW = img.naturalWidth || 1;
    const naturalH = img.naturalHeight || 1;

    const attempts: Array<{ maxDim: number; quality: number }> = [
      { maxDim: 1280, quality: 0.78 },
      { maxDim: 1024, quality: 0.65 },
      { maxDim: 800, quality: 0.55 },
      { maxDim: 640, quality: 0.45 },
    ];

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }

    for (const attempt of attempts) {
      const scale = Math.min(1, attempt.maxDim / Math.max(naturalW, naturalH));
      const width = Math.max(1, Math.round(naturalW * scale));
      const height = Math.max(1, Math.round(naturalH * scale));
      canvas.width = width;
      canvas.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      let mimeType: CommentAttachment["mimeType"] = "image/webp";
      let dataUrl = canvas.toDataURL("image/webp", attempt.quality);
      if (!dataUrl.startsWith("data:image/webp;base64,")) {
        mimeType = "image/jpeg";
        dataUrl = canvas.toDataURL("image/jpeg", attempt.quality);
      }

      if (dataUrl.length <= budget) {
        return {
          kind: "image",
          mimeType,
          dataUrl,
          name: name || `screenshot.${mimeType === "image/webp" ? "webp" : "jpg"}`,
          width,
          height,
        };
      }
    }

    throw new Error("Image is too large even after compression; try a smaller screenshot");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
