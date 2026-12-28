import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createSiteNoteHandler, type SiteNoteHandlerOptions } from "./handler.js";

async function readNodeRequestBody(req: IncomingMessage): Promise<Uint8Array | undefined> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

/**
 * Adapts a Web Fetch API handler (like `createSiteNoteHandler`) to Node's native `http` server,
 * Express, or Connect middleware — including full streaming support for Server-Sent Events.
 */
export function toNodeHandler(
  fetchHandler: (request: Request) => Promise<Response>,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const host = req.headers.host ?? "localhost";
    const protocol = "http";
    const url = new URL(req.url ?? "/", `${protocol}://${host}`);

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const body = await readNodeRequestBody(req);
    const request = new Request(url.toString(), {
      method: req.method ?? "GET",
      headers,
      signal: abortController.signal,
      ...(body ? { body } : {}),
    });

    const response = await fetchHandler(request);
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
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            res.write(Buffer.from(value));
          }
        }
      } catch {
        // Client disconnected
      } finally {
        reader.releaseLock();
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    res.end(buffer);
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
  const nodeHandler = toNodeHandler(fetchHandler);

  const server = createServer((req, res) => {
    void nodeHandler(req, res);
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
