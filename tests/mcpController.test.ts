import { createServer } from "node:net";
import { Platform } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentOperations } from "../src/agent/operations";
import {
  connectionSetups,
  DEFAULT_MCP_PORT,
  loadMcpConfig,
  parsePort,
  readToken,
  saveMcpConfig,
  tokenSecretId,
} from "../src/mcp/config";
import * as httpServer from "../src/mcp/httpServer";
import { McpServerController, type McpServerControllerDeps } from "../src/mcp/McpServerController";
import { App } from "./obsidianMock";
import { storeTest } from "./helpers/storeFixture";

const { fixture } = storeTest();
const controllers: McpServerController[] = [];
const URL_ = "http://127.0.0.1:27250/mcp";

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.stopNow();
  Platform.isDesktop = true;
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function controllerFor(host = new App(), overrides: Partial<McpServerControllerDeps> = {}) {
  const f = fixture();
  const notify = vi.fn();
  const controller = new McpServerController({
    host,
    createOps: () => createAgentOperations(f.store, f.registry),
    version: "1.0.0",
    notify,
    retryDelayMs: 5,
    ...overrides,
  });
  controllers.push(controller);
  return { controller, host, notify };
}

async function status(url: string, token: string | null) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  return response.status;
}

describe("MCP config", () => {
  it("defaults to off on the default port and keeps one vault key", () => {
    const host = new App();

    const first = loadMcpConfig(host);
    const second = loadMcpConfig(host);

    expect(first).toMatchObject({ enabled: false, port: DEFAULT_MCP_PORT });
    expect(first.vaultKey).toMatch(/^[0-9a-f]{16}$/);
    expect(second.vaultKey).toBe(first.vaultKey);
  });

  it("rebuilds untrusted stored values", () => {
    const host = new App();
    host.saveLocalStorage("subscription-calculator-mcp", { enabled: "yes", port: 80, vaultKey: "../bad" });

    expect(loadMcpConfig(host)).toMatchObject({ enabled: false, port: DEFAULT_MCP_PORT });
    expect(loadMcpConfig(host).vaultKey).toMatch(/^[0-9a-f]+$/);
  });

  it.each([["27250", 27250], [1024, 1024], ["65535", 65535], ["80", null], ["70000", null], ["12.5", null], ["", null], [" 3000 ", 3000]])(
    "parses port %j as %j", (input, expected) => {
      expect(parsePort(input)).toBe(expected);
    });

  it("stores the token in secret storage under a valid per-vault id", () => {
    const host = new App();
    const config = loadMcpConfig(host);

    expect(tokenSecretId(config)).toMatch(/^[a-z0-9-]+$/);
    expect(readToken(host, config)).toBeNull();
  });

  it("does not require a token by default", () => {
    expect(loadMcpConfig(new App()).requireToken).toBe(false);
  });

  it("builds official commands and the common block without a token", () => {
    const setups = connectionSetups(URL_, null);

    expect(setups.claudeCode).toEqual({ kind: "command", text: `claude mcp add --transport http subscriptions-calculator ${URL_}` });
    expect(setups.codex).toEqual({ kind: "command", text: `codex mcp add subscriptions-calculator --url ${URL_}` });
    expect(setups.other.kind).toBe("config");
    expect(JSON.parse(setups.other.text)).toEqual({ mcpServers: { "subscriptions-calculator": { type: "http", url: URL_ } } });
  });

  it("puts the token into the Claude Code header, a Codex TOML block and the common block", () => {
    const setups = connectionSetups(URL_, "secret-token-value");

    expect(setups.claudeCode).toEqual({
      kind: "command",
      text: `claude mcp add --transport http subscriptions-calculator ${URL_} --header "Authorization: Bearer secret-token-value"`,
    });
    expect(setups.codex).toEqual({
      kind: "config",
      target: "~/.codex/config.toml",
      text: [
        "[mcp_servers.subscriptions-calculator]",
        `url = "${URL_}"`,
        "http_headers = { \"Authorization\" = \"Bearer secret-token-value\" }",
      ].join("\n"),
    });
    expect(JSON.parse(setups.other.text)).toEqual({
      mcpServers: {
        "subscriptions-calculator": { type: "http", url: URL_, headers: { Authorization: "Bearer secret-token-value" } },
      },
    });
  });
});

describe("MCP server controller", () => {
  it("stays off by default without loading the server module", async () => {
    const loadServerModule = vi.fn(async () => httpServer);
    const { controller } = controllerFor(new App(), { loadServerModule });

    await controller.applyConfig();

    expect(controller.getStatus()).toEqual({ state: "off" });
    expect(loadServerModule).not.toHaveBeenCalled();
  });

  it("never loads the server module off desktop", async () => {
    Platform.isDesktop = false;
    const host = new App();
    saveMcpConfig(host, { ...loadMcpConfig(host), enabled: true });
    const start = vi.spyOn(httpServer, "startMcpHttpServer");
    const { controller } = controllerFor(host);

    await controller.applyConfig();

    expect(controller.getStatus()).toEqual({ state: "off" });
    expect(start).not.toHaveBeenCalled();
  });

  it("starts with a generated token, restarts on a port change and stops when disabled", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, requireToken: true });
    const { controller } = controllerFor(host);

    await controller.setEnabled(true);
    const token = controller.getToken();
    expect(controller.getStatus()).toMatchObject({ state: "listening", port });
    expect(await status(`http://127.0.0.1:${port}/mcp`, token)).toBe(200);
    expect(await status(`http://127.0.0.1:${port}/mcp`, null)).toBe(401);

    const nextPort = await freePort();
    await controller.setPort(nextPort);
    expect(controller.getStatus()).toMatchObject({ state: "listening", port: nextPort });
    await expect(status(`http://127.0.0.1:${port}/mcp`, token)).rejects.toThrow();

    await controller.setEnabled(false);
    expect(controller.getStatus()).toEqual({ state: "off" });
    await expect(status(`http://127.0.0.1:${nextPort}/mcp`, token)).rejects.toThrow();
  });

  it("rejects the old token after regeneration without restarting", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true, requireToken: true });
    const start = vi.spyOn(httpServer, "startMcpHttpServer");
    const { controller } = controllerFor(host);
    await controller.applyConfig();
    const old = controller.getToken();

    const fresh = controller.regenerateToken();

    expect(fresh).not.toBe(old);
    expect(await status(`http://127.0.0.1:${port}/mcp`, old)).toBe(401);
    expect(await status(`http://127.0.0.1:${port}/mcp`, fresh)).toBe(200);
    expect(start).toHaveBeenCalledOnce();
  });

  it("accepts requests without a token by default and creates no token", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true });
    const { controller } = controllerFor(host);

    await controller.applyConfig();

    expect(await status(`http://127.0.0.1:${port}/mcp`, null)).toBe(200);
    expect(host.secretStorage.listSecrets()).toEqual([]);
  });

  it("turns the token requirement on and off on a running server without restarting it", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true });
    const start = vi.spyOn(httpServer, "startMcpHttpServer");
    const { controller } = controllerFor(host);
    await controller.applyConfig();
    const url = `http://127.0.0.1:${port}/mcp`;

    controller.setRequireToken(true);
    const token = controller.getToken();
    expect(await status(url, null)).toBe(401);
    expect(await status(url, token)).toBe(200);
    expect(loadMcpConfig(host).requireToken).toBe(true);

    controller.setRequireToken(false);
    expect(await status(url, null)).toBe(200);
    expect(start).toHaveBeenCalledOnce();
  });

  it("ignores token requirement changes after stopNow", () => {
    const host = new App();
    const { controller } = controllerFor(host);
    controller.stopNow();

    controller.setRequireToken(true);

    expect(loadMcpConfig(host).requireToken).toBe(false);
    expect(controller.hasToken()).toBe(false);
  });

  it("settles rapid enable/disable toggles on the last choice without leaking a listener", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port });
    const { controller } = controllerFor(host);
    const url = `http://127.0.0.1:${port}/mcp`;

    await Promise.all([true, false, true, false, true].map((enabled) => controller.setEnabled(enabled)));
    expect(controller.getStatus()).toMatchObject({ state: "listening", port });
    expect(await status(url, null)).toBe(200);

    await Promise.all([false, true, false].map((enabled) => controller.setEnabled(enabled)));
    expect(controller.getStatus()).toEqual({ state: "off" });
    await expect(status(url, null)).rejects.toThrow();

    await controller.setEnabled(true);
    expect(await status(url, null)).toBe(200);
  });

  it("retries a busy port, then reports it once", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const address = blocker.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const host = new App();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true });
    const start = vi.spyOn(httpServer, "startMcpHttpServer");
    const { controller, notify } = controllerFor(host, { portRetries: 2 });
    try {
      await controller.applyConfig();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    expect(start).toHaveBeenCalledTimes(3);
    expect(controller.getStatus()).toMatchObject({ state: "error", code: "PORT_IN_USE", port });
    expect(notify).toHaveBeenCalledExactlyOnceWith(`MCP server: Port ${port} is in use. Choose another port in settings.`);
  });

  it("reports a failed module load instead of staying in starting", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const host = new App();
    saveMcpConfig(host, { ...loadMcpConfig(host), enabled: true });
    const { controller, notify } = controllerFor(host, {
      loadServerModule: () => Promise.reject(new Error("renderer refused module")),
    });

    await expect(controller.applyConfig()).resolves.toBeUndefined();

    expect(controller.getStatus()).toMatchObject({ state: "error", code: "START_FAILED" });
    expect(notify).toHaveBeenCalledOnce();
  });

  it("retries the same port after a failed start", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const address = blocker.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const host = new App();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true });
    const { controller } = controllerFor(host, { portRetries: 0 });
    await controller.applyConfig();
    expect(controller.getStatus()).toMatchObject({ state: "error" });

    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await controller.setPort(port);

    expect(controller.getStatus()).toMatchObject({ state: "listening", port });
  });

  it("closes a server whose start finishes after stopNow", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true });
    let releaseLoad!: () => void;
    const loaded = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const { controller } = controllerFor(host, {
      loadServerModule: async () => { await loaded; return httpServer; },
    });

    const applying = controller.applyConfig();
    controller.stopNow();
    releaseLoad();
    await applying;

    await expect(status(`http://127.0.0.1:${port}/mcp`, "x".repeat(20))).rejects.toThrow();
  });

  it("releases the port on stopNow so a reloaded instance can listen", async () => {
    const host = new App();
    const port = await freePort();
    saveMcpConfig(host, { ...loadMcpConfig(host), port, enabled: true });
    const first = controllerFor(host).controller;
    await first.applyConfig();

    first.stopNow();
    const second = controllerFor(host).controller;
    await second.applyConfig();

    expect(second.getStatus()).toMatchObject({ state: "listening", port });
  });
});
