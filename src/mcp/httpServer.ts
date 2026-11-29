/// <reference types="node" />
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { Platform } from "obsidian";
import type { AgentOperations } from "../agent/operations";
import { MCP_SERVER_NAME, MCP_SERVER_TITLE } from "./config";
import { registerSubscriptionTools, SERVER_INSTRUCTIONS } from "./tools";

/**
 * Loaded lazily, and only on desktop, when the user enables the MCP server. Every
 * request passes Host, Origin, path and (when required) bearer-token checks on the raw Node
 * request before the SDK sees it: inside Obsidian the SDK builds a Chromium
 * `Request`, which drops forbidden headers such as Host and Origin.
 */

type NodeHttp = typeof import("node:http");
type IncomingMessage = InstanceType<NodeHttp["IncomingMessage"]>;
type ServerResponse = InstanceType<NodeHttp["ServerResponse"]>;
type HttpServer = ReturnType<NodeHttp["createServer"]>;

export const MCP_PATH = "/mcp";
export const MCP_HOST = "127.0.0.1";
const MAX_REQUEST_BODY_SIZE = 1_000_000;

export type McpStartErrorCode = "PORT_IN_USE" | "PORT_DENIED" | "START_FAILED";

export class McpStartError extends Error {
  constructor(readonly code: McpStartErrorCode, message: string, readonly cause?: unknown) {
    super(message);
    this.name = "McpStartError";
  }
}

export interface McpHttpServerOptions {
  port: number;
  /** Read on every request, so turning the requirement on or off applies without a restart. */
  requiresToken: () => boolean;
  /** Read on every request, so a regenerated token applies without a restart. */
  getToken: () => string | null;
  ops: AgentOperations;
  version: string;
}

export interface RunningMcpHttpServer {
  readonly port: number;
  /** Stops accepting and drops open connections synchronously (plugin unload). */
  closeNow(): void;
  /** Stops and resolves once the listening socket is released. */
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function requestPath(url: string | undefined): string {
  const raw = url ?? "/";
  const query = raw.indexOf("?");
  return query === -1 ? raw : raw.slice(0, query);
}

function bearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer[ ]+([^\s]+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

export async function startMcpHttpServer(options: McpHttpServerOptions): Promise<RunningMcpHttpServer> {
  if (!Platform.isDesktop) throw new McpStartError("START_FAILED", "The MCP server is only available on desktop.");
  const http = await import("node:http");
  const crypto = await import("node:crypto");

  const digest = (value: string) => crypto.createHash("sha256").update(value, "utf8").digest();
  const authorized = (req: IncomingMessage): boolean => {
    if (!options.requiresToken()) return true;
    // A required but missing token refuses every request instead of opening the server.
    const expected = options.getToken();
    const presented = bearerToken(req.headers.authorization);
    if (!expected || !presented) return false;
    return crypto.timingSafeEqual(digest(presented), digest(expected));
  };

  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: MCP_SERVER_NAME, title: MCP_SERVER_TITLE, version: options.version },
      // The tool list never changes at runtime, so no list-changed notifications are promised.
      { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: { listChanged: false } } }
    );
    registerSubscriptionTools(server, options.ops);
    return server;
  }, {
    // Default response mode: results are never preceded by progress or log messages.
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    onerror: (error) => console.debug("MCP request rejected:", error.message),
  });
  const nodeHandler = toNodeHandler(handler, {
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    onerror: (error) => console.error("MCP request failed:", error),
  });
  const validateHost = localhostHostValidation();
  // Stricter than the SDK's hostname-only check: a browser page on another local
  // port (a dev server, another tool's web UI) is refused too. Agents send no Origin.
  const validateOrigin = (req: IncomingMessage, res: ServerResponse): boolean => {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    const allowed = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
    if (allowed.includes(origin)) return true;
    sendJson(res, 403, { error: "Requests from web pages are not allowed." });
    return false;
  };

  const server: HttpServer = http.createServer((req, res) => {
    // DNS rebinding and cross-site browser requests are refused before anything else.
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (requestPath(req.url) !== MCP_PATH) {
      sendJson(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
      return;
    }
    if (!authorized(req)) {
      sendJson(res, 401, { error: "Missing or invalid bearer token." }, {
        "www-authenticate": "Bearer realm=\"subscription-calculator\"",
      });
      return;
    }
    void nodeHandler(req, res).catch((error: unknown) => {
      console.error("MCP request failed:", error);
      sendJson(res, 500, { error: "Internal server error." });
    });
  });
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error & { code?: string }) => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") {
        reject(new McpStartError("PORT_IN_USE", `Port ${options.port} is already in use.`, error));
      } else if (error.code === "EACCES") {
        reject(new McpStartError("PORT_DENIED", `Port ${options.port} is not allowed.`, error));
      } else {
        reject(new McpStartError("START_FAILED", "The MCP server could not start.", error));
      }
    };
    const onListening = () => {
      server.off("error", onError);
      server.on("error", (error) => console.error("MCP server error:", error));
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ port: options.port, host: MCP_HOST, exclusive: true });
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  const released = new Promise<void>((resolve) => server.once("close", () => resolve()));
  let closed = false;
  const closeNow = () => {
    if (closed) return;
    closed = true;
    void handler.close().catch(() => undefined);
    server.close();
    server.closeAllConnections();
  };

  return {
    port,
    closeNow,
    close: () => {
      closeNow();
      return released;
    },
  };
}
