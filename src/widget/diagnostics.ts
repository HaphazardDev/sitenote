import type { CommentAttachment, DiagnosticError } from "../core/index.js";

const MAX_RECENT_ERRORS = 6;
const recentErrors: DiagnosticError[] = [];
let installed = false;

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
 * Installs lightweight global error/console.error capture once per page so recent runtime
 * errors can be included as context for AI coding agents.
 */
export function ensureDiagnosticsInstalled(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  const origError = console.error.bind(console);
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
    origError(...args);
  };

  window.addEventListener("error", (event) => {
    const message = event.message || (event.error instanceof Error ? event.error.message : "Script error");
    const source = event.filename
      ? `${event.filename}${event.lineno ? `:${event.lineno}` : ""}`
      : undefined;
    pushError({
      kind: "window.error",
      message: message.slice(0, 360),
      timestamp: new Date().toISOString(),
      ...(source ? { source: source.slice(0, 180) } : {}),
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const message = stringifyArg(event.reason) || "Unhandled promise rejection";
    pushError({
      kind: "unhandledrejection",
      message: message.slice(0, 360),
      timestamp: new Date().toISOString(),
    });
  });
}

export function getRecentDiagnostics(): DiagnosticError[] {
  return recentErrors.slice();
}

/**
 * Compresses and resizes a user-selected or clipboard-pasted image so attachments stay
 * lightweight across mobile networks and fit well inside default server payload limits.
 */
export async function compressImageAttachment(
  file: Blob,
  name?: string,
  maxDimension = 1280,
): Promise<CommentAttachment> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image attachment"));
      el.src = objectUrl;
    });

    const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }
    ctx.drawImage(img, 0, 0, width, height);

    // Prefer WebP when supported; fall back to JPEG
    let mimeType: CommentAttachment["mimeType"] = "image/webp";
    let dataUrl = canvas.toDataURL("image/webp", 0.78);
    if (!dataUrl.startsWith("data:image/webp;base64,")) {
      mimeType = "image/jpeg";
      dataUrl = canvas.toDataURL("image/jpeg", 0.8);
    }

    // If still large, downscale quality slightly
    if (dataUrl.length > 320_000) {
      mimeType = "image/jpeg";
      dataUrl = canvas.toDataURL("image/jpeg", 0.6);
    }

    return {
      kind: "image",
      mimeType,
      dataUrl,
      name: name || `screenshot.${mimeType === "image/webp" ? "webp" : "jpg"}`,
      width,
      height,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
