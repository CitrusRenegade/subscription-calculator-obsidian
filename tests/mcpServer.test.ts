import { createServer } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentOperations } from "../src/agent/operations";
import { McpStartError, startMcpHttpServer, type RunningMcpHttpServer } from "../src/mcp/httpServer";
import { storeTest } from "./helpers/storeFixture";

const { fixture } = storeTest();
const TOKEN = "test-token-0123456789";
const servers: RunningMcpHttpServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function start(options: { token?: string | null; port?: number; requireToken?: boolean } = {}) {
  const save = vi.fn(async () => undefined);
  const f = fixture(undefined, save);
  f.data.settings.faviconProvider = "none";
  const notify = vi.fn();
  f.store.subscribe(notify);
  let token: string | null = options.token === undefined ? TOKEN : options.token;
  const server = await startMcpHttpServer({
    port: options.port ?? 0,
    requiresToken: () => options.requireToken ?? true,
    getToken: () => token,
    ops: createAgentOperations(f.store, f.registry),
    version: "9.9.9",
  });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}/mcp`;
  return { ...f, save, notify, server, url, setToken: (next: string | null) => { token = next; } };
}

async function connect(url: string, token: string | null = TOKEN): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(url), token === null ? {} : {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

function structured<T>(result: { structuredContent?: unknown }): T {
  return result.structuredContent as T;
}

function rawPost(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("MCP HTTP boundary", () => {
  it("refuses requests without a valid bearer token", async () => {
    const { url } = await start();

    const missing = await fetch(url, { method: "POST", body: "{}" });
    const wrong = await rawPost(url, {}, { authorization: "Bearer nope" });

    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("Bearer");
    expect(wrong.status).toBe(401);
  });

  it("refuses every request while no token exists", async () => {
    const { url } = await start({ token: null });

    expect((await rawPost(url, {})).status).toBe(401);
  });

  it("applies a regenerated token to the next request without a restart", async () => {
    const { url, setToken } = await start();
    setToken("rotated-token-abcdef");

    expect((await rawPost(url, {})).status).toBe(401);
    expect((await rawPost(url, {}, { authorization: "Bearer rotated-token-abcdef" })).status).not.toBe(401);
  });

  it("rejects foreign Origin and Host headers before authentication", async () => {
    const { url, server } = await start();
    const http = await import("node:http");

    const origin = await rawPost(url, {}, { origin: "https://evil.example" });
    const host = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.port, path: "/mcp", method: "POST",
        headers: { host: `evil.example:${server.port}`, authorization: `Bearer ${TOKEN}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end("{}");
    });

    expect(origin.status).toBe(403);
    expect(host).toBe(403);
  });

  it("serves requests without a token when none is required, still refusing foreign origins", async () => {
    const { url } = await start({ requireToken: false, token: null });

    const plain = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });
    const foreign = await fetch(url, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });

    expect(plain.status).toBe(200);
    expect(foreign.status).toBe(403);
  });

  it("lets the official client work without a token when none is required", async () => {
    const { url } = await start({ requireToken: false, token: null });
    const client = await connect(url, null);

    const result = await client.callTool({ name: "list_currencies", arguments: {} });

    expect(result.isError).not.toBe(true);
  });

  it("refuses pages on other local ports but accepts its own origin", async () => {
    const { url, server } = await start({ requireToken: false, token: null });
    const post = (origin: string) => fetch(url, {
      method: "POST",
      headers: { origin, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });

    expect((await post("http://localhost:3000")).status).toBe(403);
    expect((await post("http://127.0.0.1:1")).status).toBe(403);
    expect((await post("null")).status).toBe(403);
    expect((await post(`http://127.0.0.1:${server.port}`)).status).toBe(200);
  });

  it("serves only the /mcp path", async () => {
    const { url } = await start();

    expect((await rawPost(url.replace("/mcp", "/other"), {})).status).toBe(404);
  });

  it("reports a busy port as PORT_IN_USE", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const address = blocker.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await expect(start({ port })).rejects.toBeInstanceOf(McpStartError);
      await expect(start({ port })).rejects.toMatchObject({ code: "PORT_IN_USE" });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("releases the port synchronously enough to listen again after closeNow", async () => {
    const { server } = await start();
    const port = server.port;
    server.closeNow();
    await server.close();

    const again = await start({ port });
    expect(again.server.port).toBe(port);
  });
});

describe("MCP tools over the official client", () => {
  it("advertises the server identity and tool set with annotations and strict input schemas", async () => {
    const { url } = await start();
    const client = await connect(url);

    expect(client.getServerVersion()).toMatchObject({
      name: "subscriptions-calculator",
      title: "Subscriptions Calculator",
      version: "9.9.9",
    });
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([
      "create_custom_currency", "create_subscription", "delete_custom_currency", "delete_subscription",
      "get_spending_summary", "get_subscription", "list_currencies", "list_subscriptions",
      "update_custom_currency", "update_subscription",
    ]);
    expect(byName.get("list_subscriptions")?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.get("delete_subscription")?.annotations).toMatchObject({ destructiveHint: true });
    expect(byName.get("create_subscription")?.annotations).toMatchObject({ destructiveHint: false });
    expect(byName.get("create_subscription")?.inputSchema).toMatchObject({ additionalProperties: false });
    expect(client.getInstructions()).toContain("never converted");
  });

  it("runs a full create, list, pause, summary and delete flow", async () => {
    const { url, data, notify } = await start();
    const client = await connect(url);

    const created = structured<{ subscription: { id: string } }>(await client.callTool({
      name: "create_subscription", arguments: { name: "Netflix", price: 12.5, period: "monthly", startDate: "2026-01-15" },
    }));
    const id = created.subscription.id;
    expect(data.subscriptions[0]?.price).toEqual({ amountMinor: 1250, currencyCode: "USD" });
    expect(notify).toHaveBeenCalled();

    const listed = structured<{ count: number }>(await client.callTool({ name: "list_subscriptions", arguments: {} }));
    expect(listed.count).toBe(1);

    const summary = structured<{ totals: Array<{ perYear: { decimal: string } }> }>(
      await client.callTool({ name: "get_spending_summary", arguments: {} }));
    expect(summary.totals[0]?.perYear.decimal).toBe("150.00");

    const paused = structured<{ subscription: { status: string }; previous: { status: string } }>(
      await client.callTool({ name: "update_subscription", arguments: { id, status: "disabled" } }));
    expect(paused.subscription.status).toBe("disabled");
    expect(paused.previous.status).toBe("enabled");

    const deleted = structured<{ deleted: { name: string } }>(
      await client.callTool({ name: "delete_subscription", arguments: { id } }));
    expect(deleted.deleted.name).toBe("Netflix");
    expect(data.subscriptions).toEqual([]);
  });

  it("previews writes without saving or notifying", async () => {
    const { url, save, notify, data } = await start();
    const client = await connect(url);

    const result = await client.callTool({
      name: "create_subscription", arguments: { name: "Preview", price: "1", dryRun: true },
    });

    expect(result.isError).not.toBe(true);
    expect(structured<{ dryRun: boolean }>(result).dryRun).toBe(true);
    expect(data.subscriptions).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("returns domain failures as tool errors with stable codes", async () => {
    const { url } = await start();
    const client = await connect(url);

    const missing = await client.callTool({ name: "get_subscription", arguments: { id: "missing" } });
    const invalid = await client.callTool({ name: "create_subscription", arguments: { name: "X", price: "abc" } });

    expect(missing.isError).toBe(true);
    expect(structured<{ error: { code: string } }>(missing).error.code).toBe("NOT_FOUND");
    expect(structured<{ error: { code: string; field: string } }>(invalid).error).toMatchObject({
      code: "VALIDATION_FAILED", field: "price",
    });
  });

  it("rejects unknown arguments instead of silently dropping them", async () => {
    const { url, data } = await start();
    const client = await connect(url);

    const result = await client.callTool({
      name: "create_subscription", arguments: { name: "X", price: "1", colour: "red" },
    });

    expect(result.isError).toBe(true);
    expect(data.subscriptions).toEqual([]);
  });

  it("manages custom currencies", async () => {
    const { url } = await start();
    const client = await connect(url);

    const created = structured<{ currency: { code: string } }>(await client.callTool({
      name: "create_custom_currency", arguments: { label: "Points", scale: 0 },
    }));
    const removed = structured<{ outcome: string }>(await client.callTool({
      name: "delete_custom_currency", arguments: { code: created.currency.code },
    }));

    expect(created.currency.code).toMatch(/^CUSTOM_/);
    expect(removed.outcome).toBe("deleted");
  });

  it("serves a 2025-era initialize client next to the modern client", async () => {
    const { url } = await start();

    const init = await rawPost(url, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "1" } },
    });
    expect(init.status).toBe(200);
    expect(await init.text()).toContain("2025-06-18");

    const call = await rawPost(url, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "list_currencies", arguments: {} },
    }, { "mcp-protocol-version": "2025-06-18" });
    expect(call.status).toBe(200);
    expect(await call.text()).toContain("USD");
  });
});
