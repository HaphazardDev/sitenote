import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { SiteNotePayloadTooLargeError } from "../core/index.js";
import {
  createSiteNoteHandler,
  DEFAULT_MAX_BODY_BYTES,
  registerRequestPeerAddress,
  type SiteNoteHandlerOptions,
} from "./handler.js";

export interface ToNodeHandlerOptions {
  /** Max request body size enforced while streaming chunks (default: 600_000). */
  maxBodyBytes?: number;
}

async function readNodeRequestBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<Uint8Array | undefined> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return undefined;
  }

  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string") {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      req.resume();
      throw new SiteNotePayloadTooLargeError(
        `Request body exceeds limit of ${maxBodyBytes} bytes`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBodyBytes) {
      req.resume();
      throw new SiteNotePayloadTooLargeError(
        `Request body exceeds limit of ${maxBodyBytes} bytes`,
      );
    }
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function waitForDrain(res: ServerResponse, timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onClose);
    };

    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onClose);
  });
}

function writeJsonError(res: ServerResponse, status: number, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: message }));
  } else {
    res.destroy();
  }
}

/**
 * Adapts a Web Fetch API handler (like `createSiteNoteHandler`) to Node's native `http` server,
 * Express, or Connect middleware — with bounded body streaming, full error isolation,
 * unforgeable peer IP registration, and SSE backpressure handling.
 */
export function toNodeHandler(
  fetchHandler: (request: Request) => Promise<Response>,
  options: ToNodeHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return async (req: IncomingMessage, res: ServerResponse) => {
    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      const host = req.headers.host || "localhost";
      let url: URL;
      try {
        url = new URL(req.url ?? "/", `http://${host}`);
      } catch {
        writeJsonError(res, 400, "Malformed request URL");
        return;
      }

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        try {
          if (Array.isArray(value)) {
            for (const v of value) headers.append(key, v);
          } else {
            headers.set(key, value);
          }
        } catch {
          // Skip invalid header values gracefully
        }
      }

      let body: Uint8Array | undefined;
      try {
        body = await readNodeRequestBody(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof SiteNotePayloadTooLargeError) {
          writeJsonError(res, 413, err.message);
          return;
        }
        if (abortController.signal.aborted || req.aborted) {
          return;
        }
        writeJsonError(res, 400, "Failed to read request body");
        return;
      }

      const request = new Request(url.toString(), {
        method: req.method ?? "GET",
        headers,
        signal: abortController.signal,
        ...(body ? { body } : {}),
      });

      const peerAddress = req.socket?.remoteAddress;
      if (peerAddress) {
        registerRequestPeerAddress(request, peerAddress);
      }

      const response = await fetchHandler(request);
      if (res.writableEnded || res.destroyed) return;

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (!response.body) {
        res.end();
        return;
      }

      const isEventStream = response.headers.get("content-type")?.includes("text/event-stream");
      if (isEventStream) {
        res.flushHeaders?.();
        const reader = response.body.getReader();
        try {
          while (!abortController.signal.aborted && !res.destroyed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const ok = res.write(Buffer.from(value));
              if (!ok) {
                const drained = await waitForDrain(res, 10_000);
                if (!drained) {
                  await reader.cancel("Client backpressure timeout").catch(() => undefined);
                  break;
                }
              }
            }
          }
        } catch {
          await reader.cancel().catch(() => undefined);
        } finally {
          reader.releaseLock();
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        return;
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      if (!res.writableEnded && !res.destroyed) {
        res.end(buffer);
      }
    } catch (err) {
      if (abortController.signal.aborted) return;
      console.error("[sitenote] Node HTTP adapter error:", err);
      writeJsonError(res, 500, "Internal server error");
    }
  };
}

export interface StartServerOptions extends SiteNoteHandlerOptions {
  port?: number;
  host?: string;
}

export interface RunningSiteNoteServer {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Starts a zero-dependency standalone Node HTTP server running SiteNote.
 */
export async function startSiteNoteServer(
  options: StartServerOptions,
): Promise<RunningSiteNoteServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4747;
  const fetchHandler = createSiteNoteHandler(options);
  const nodeHandler = toNodeHandler(fetchHandler, {
    maxBodyBytes: options.maxBodyBytes,
  });

  const server = createServer((req, res) => {
    nodeHandler(req, res).catch((err) => {
      console.error("[sitenote] Unhandled request error:", err);
      writeJsonError(res, 500, "Internal server error");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr?.port ?? port;
  const basePath = options.basePath ?? "/api";
  const url = `http://${host === "0.0.0.0" ? "localhost" : host}:${actualPort}${basePath}`;

  return {
    server,
    url,
    port: actualPort,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await options.store.close?.();
    },
  };
}
