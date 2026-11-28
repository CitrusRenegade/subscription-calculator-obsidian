import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import SubscriptionCalculatorPlugin from "../src/main";

vi.mock("../src/ui/components/openModalInDocument", () => ({ openModalInDocument: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

function lifecyclePlugin() {
  const plugin = new SubscriptionCalculatorPlugin({} as never, {} as never);
  Object.assign(plugin.app, { vault: { configDir: ".test-config" } });
  (plugin as unknown as { manifest: { id: string; dir: string; version: string } }).manifest = {
    id: "subscription-calculator",
    dir: ".test-config/plugins/subscription-calculator",
    version: "1.0.0",
  };
  return plugin as unknown as {
    app: { saveLocalStorage(key: string, data: unknown): void };
    mcp: { getStatus(): unknown };
    loadData: () => Promise<unknown>;
    saveData: (data: unknown) => Promise<void>;
    onload: () => Promise<void>;
    onunload: () => void;
    runRegisteredCleanups: () => void;
  };
}

describe("plugin MCP lifecycle", () => {
  it("starts an enabled MCP server without awaiting it and releases the port on unload", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    const plugin = lifecyclePlugin();
    plugin.loadData = async () => null;
    plugin.saveData = async () => undefined;
    plugin.app.saveLocalStorage("subscription-calculator-mcp", { enabled: true, port, vaultKey: "0123456789abcdef" });

    await plugin.onload();
    await vi.waitFor(() => expect(plugin.mcp.getStatus()).toMatchObject({ state: "listening", port }));

    plugin.onunload();
    plugin.runRegisteredCleanups();
    const reused = createServer();
    await new Promise<void>((resolve, reject) => {
      reused.once("error", reject);
      reused.listen(port, "127.0.0.1", () => resolve());
    });
    await new Promise<void>((resolve) => reused.close(() => resolve()));
  });
});
