import type { Server } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  SessionTable,
  bearerMatches,
  hostHeaderAllowed,
  originHeaderAllowed,
  type HttpServerConfig,
} from "./httpSecurity.js";

export interface BoundHttpServer {
  server: Server;
  address: string;
  port: number;
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function readLimitedBody(req: Request, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > limit) {
        const error = new Error("Request body too large");
        (error as Error & { statusCode: number }).statusCode = 413;
        req.pause();
        fail(error);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (error: Error) => fail(error);
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

export function createMcpHttpApp(server: McpServer, config: HttpServerConfig): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // Session ids are a single query parameter. The simple parser does not use qs.
  app.set("query parser", "simple");

  const sessions = new SessionTable<SSEServerTransport>(config.maxSessions, config.sessionIdleMs);
  const reap = (): void => {
    for (const transport of sessions.evict()) {
      void transport.close().catch(() => undefined);
    }
  };
  const sweep = setInterval(reap, Math.min(config.sessionIdleMs, 60_000));
  sweep.unref();

  const guard = (req: Request, res: Response, next: NextFunction): void => {
    const host = singleHeader(req.headers.host);
    const origin = singleHeader(req.headers.origin);
    if (!hostHeaderAllowed(host, config.host, config.allowedHosts) || !originHeaderAllowed(origin, config.host, config.allowedOrigins)) {
      res.status(403).json({ error: "Forbidden host or origin" });
      return;
    }
    const length = singleHeader(req.headers["content-length"]);
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > config.maxBodyBytes)) {
      res.status(413).json({ error: "Request body too large" });
      return;
    }
    next();
  };

  const requireBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (!config.token) {
      next();
      return;
    }
    if (!bearerMatches(singleHeader(req.headers.authorization), config.token)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  };

  app.use(guard);

  app.get("/sse", requireBearer, async (_req, res) => {
    reap();
    if (sessions.size >= config.maxSessions) {
      res.status(503).json({ error: "Too many sessions" });
      return;
    }
    const transport = new SSEServerTransport("/messages", res);
    if (!sessions.add(transport.sessionId, transport)) {
      res.status(503).json({ error: "Too many sessions" });
      return;
    }
    res.on("close", () => {
      sessions.delete(transport.sessionId);
    });
    try {
      await server.connect(transport);
    } catch (error) {
      sessions.delete(transport.sessionId);
      console.error("SSE session failed:", error instanceof Error ? error.message : error);
      if (!res.headersSent) {
        res.status(500).json({ error: "Failed to open session" });
      } else {
        res.end();
      }
    }
  });

  app.post("/messages", requireBearer, async (req, res) => {
    let bodyText: string;
    try {
      bodyText = await readLimitedBody(req, config.maxBodyBytes);
    } catch (error) {
      const tooLarge =
        error instanceof Error && "statusCode" in error && (error as { statusCode?: number }).statusCode === 413;
      if (!res.headersSent) {
        res.status(tooLarge ? 413 : 400).json({
          error: tooLarge ? "Request body too large" : "Invalid message",
        });
      }
      if (!req.readableEnded) req.destroy();
      return;
    }

    reap();
    const raw = req.query.sessionId;
    const sessionId = typeof raw === "string" ? raw : undefined;
    const transport = sessionId ? sessions.get(sessionId) : undefined;
    if (!sessionId || !transport) {
      res.status(400).json({ error: "Invalid or expired session" });
      return;
    }
    sessions.touch(sessionId);
    try {
      await transport.handlePostMessage(req, res, bodyText);
    } catch (error) {
      console.error("SSE message failed:", error instanceof Error ? error.message : error);
      if (!res.headersSent) {
        res.status(400).json({ error: "Invalid message" });
      }
    }
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: "graph-polymarket-mcp" });
  });

  return app;
}

export function listenMcpHttp(app: express.Express, port: number, host: string): Promise<BoundHttpServer> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("HTTP server did not bind a TCP address"));
        return;
      }
      resolve({ server, address: addr.address, port: addr.port });
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });
}
