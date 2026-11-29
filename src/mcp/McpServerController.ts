import { Platform } from "obsidian";
import type { AgentOperations } from "../agent/operations";
import {
  ensureToken,
  loadMcpConfig,
  mcpUrl,
  readToken,
  regenerateToken,
  saveMcpConfig,
  type McpConfig,
  type McpConfigHost,
} from "./config";
import type { McpStartErrorCode, RunningMcpHttpServer } from "./httpServer";

export type McpServerStatus =
  | { state: "off" }
  | { state: "starting"; port: number }
  | { state: "listening"; port: number; url: string }
  | { state: "error"; port: number; code: McpStartErrorCode; message: string };

type HttpServerModule = typeof import("./httpServer");

export interface McpServerControllerDeps {
  host: McpConfigHost;
  createOps: () => AgentOperations;
  version: string;
  /** Reports a start failure the user should act on. */
  notify: (message: string) => void;
  /** Test seam; production loads the server module lazily. */
  loadServerModule?: () => Promise<HttpServerModule | null>;
  /** Retries after EADDRINUSE: a reloaded plugin's old socket may still be closing. */
  portRetries?: number;
  retryDelayMs?: number;
}

/** Desktop-only lazy load: nothing of the SDK or node:http is evaluated until needed. */
async function loadHttpServer(): Promise<HttpServerModule | null> {
  if (!Platform.isDesktop) return null;
  return import("./httpServer");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Owns the MCP server lifecycle. Config changes are applied one at a time;
 * `stopNow` releases the socket synchronously for plugin unload and wins over
 * any start still in flight.
 */
export class McpServerController {
  private config: McpConfig;
  private running: RunningMcpHttpServer | null = null;
  private status: McpServerStatus = { state: "off" };
  private readonly listeners = new Set<() => void>();
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: McpServerControllerDeps) {
    this.config = loadMcpConfig(deps.host);
  }

  getConfig(): McpConfig {
    return { ...this.config };
  }

  getStatus(): McpServerStatus {
    return { ...this.status };
  }

  getUrl(): string {
    return mcpUrl(this.config.port);
  }

  /** The current token, created on first use. */
  getToken(): string {
    return ensureToken(this.deps.host, this.config);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.config = { ...this.config, enabled };
    saveMcpConfig(this.deps.host, this.config);
    await this.applyConfig();
  }

  /** Applying the current port again retries a server that failed to start. */
  async setPort(port: number): Promise<void> {
    if (port === this.config.port && this.status.state !== "error") return;
    this.config = { ...this.config, port };
    saveMcpConfig(this.deps.host, this.config);
    await this.applyConfig();
  }

  /**
   * Applies to the next request without restarting the server. Turning it on
   * creates the token first, so the server never requires a token that is missing.
   */
  setRequireToken(required: boolean): void {
    if (this.disposed) return;
    if (required) ensureToken(this.deps.host, this.config);
    this.config = { ...this.config, requireToken: required };
    saveMcpConfig(this.deps.host, this.config);
  }

  /** Whether a token exists, used or not; agents may still hold an earlier one. */
  hasToken(): boolean {
    return readToken(this.deps.host, this.config) !== null;
  }

  /** Old tokens stop working on the next request; the server keeps running. */
  regenerateToken(): string {
    return regenerateToken(this.deps.host, this.config);
  }

  /** Brings the running server in line with the saved config. */
  applyConfig(): Promise<void> {
    const next = this.chain.then(() => this.apply());
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Synchronous shutdown for plugin unload; later applies are ignored. */
  stopNow(): void {
    this.disposed = true;
    this.running?.closeNow();
    this.running = null;
    this.listeners.clear();
  }

  private async apply(): Promise<void> {
    if (this.disposed) return;
    if (this.running) {
      const previous = this.running;
      this.running = null;
      await previous.close();
    }
    if (!this.config.enabled) {
      this.setStatus({ state: "off" });
      return;
    }
    const port = this.config.port;
    this.setStatus({ state: "starting", port });
    let module: HttpServerModule | null;
    try {
      module = await (this.deps.loadServerModule ?? loadHttpServer)();
      // A required but missing token is created here, before the server listens.
      if (module && this.config.requireToken) ensureToken(this.deps.host, this.config);
    } catch (error) {
      this.fail(port, "START_FAILED", error);
      return;
    }
    if (!module) {
      this.setStatus({ state: "off" });
      return;
    }
    const retries = this.deps.portRetries ?? 5;
    for (let attempt = 0; ; attempt++) {
      if (this.disposed) return;
      try {
        const server = await module.startMcpHttpServer({
          port,
          requiresToken: () => this.config.requireToken,
          getToken: () => readToken(this.deps.host, this.config),
          ops: this.deps.createOps(),
          version: this.deps.version,
        });
        if (this.disposed) {
          server.closeNow();
          return;
        }
        this.running = server;
        this.setStatus({ state: "listening", port: server.port, url: mcpUrl(server.port) });
        return;
      } catch (error) {
        const code: McpStartErrorCode = error instanceof module.McpStartError ? error.code : "START_FAILED";
        if (code === "PORT_IN_USE" && attempt < retries) {
          await delay(this.deps.retryDelayMs ?? 200);
          continue;
        }
        this.fail(port, code, error);
        return;
      }
    }
  }

  private fail(port: number, code: McpStartErrorCode, error: unknown): void {
    if (this.disposed) return;
    const message = code === "PORT_IN_USE"
      ? `Port ${port} is in use. Choose another port in settings.`
      : code === "PORT_DENIED"
        ? `Port ${port} is not allowed. Choose another port in settings.`
        : "The MCP server could not start.";
    if (code === "START_FAILED") console.error("MCP server failed to start:", error);
    this.setStatus({ state: "error", port, code, message });
    this.deps.notify(`MCP server: ${message}`);
  }

  private setStatus(status: McpServerStatus): void {
    this.status = status;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("MCP status listener failed:", error);
      }
    }
  }
}
