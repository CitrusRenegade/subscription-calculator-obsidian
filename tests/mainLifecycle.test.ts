import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Notice } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import SubscriptionCalculatorPlugin from "../src/main";
import { StoredDataCompatibilityError } from "../src/data/dataCompatibility";
import { openModalInDocument } from "../src/ui/components/openModalInDocument";
import { toAgentErrorDetail } from "../src/agent/operations";
vi.mock("../src/ui/components/openModalInDocument", () => ({ openModalInDocument: vi.fn() }));

interface LifecyclePlugin {
  manifest: { id: string; dir?: string };
  loadData: () => Promise<unknown>;
  saveData: (data: unknown) => Promise<void>;
  onload: () => Promise<void>;
  onunload: () => void;
  store: {
    flushDisableGracePeriods(): Promise<void>;
    dispose(): void;
  } | undefined;
  registeredViewTypes: string[];
  cliHandlers: Map<string, unknown>;
  runRegisteredCleanups: () => void;
}

function lifecyclePlugin(): LifecyclePlugin {
  const plugin = new SubscriptionCalculatorPlugin({} as never, {} as never);
  Object.assign(plugin.app, { vault: { configDir: ".test-config" } });
  (plugin as unknown as { manifest: { id: string; dir: string } }).manifest = {
    id: "subscription-calculator",
    dir: ".obsidian/plugins/subscription-calculator",
  };
  return plugin as unknown as LifecyclePlugin;
}

async function writeTempDataJson(content: string): Promise<{ file: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "subcalc43-"));
  const file = path.join(dir, "data.json");
  await writeFile(file, content);
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const FUTURE_DATA_JSON = JSON.stringify(
  {
    schemaVersion: 6,
    futureOnly: "sentinel-root",
    settings: { defaultCurrency: "TOK" },
    customCurrencies: [
      { code: "TOK", label: "TOK", scale: 0, source: "custom", isArchived: true },
    ],
    subscriptions: [
      {
        id: "future-record",
        name: "Future",
        status: "enabled",
        price: { amountMinor: 1000, currencyCode: "USD" },
        createdOn: "2026-10-23",
        updatedOn: "2026-10-23",
        futureOnlyRecord: "sentinel-record",
      },
      ],
  },
  null,
  2
) + "\n";

const notices = Notice as unknown as {
  messages: string[];
  reset(): void;
};

describe("plugin startup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("routes command dialogs to the subscription view document", async () => {
    const plugin = new SubscriptionCalculatorPlugin({} as never, {} as never);
    const owner = {} as Document;
    const leaf = { view: { containerEl: { ownerDocument: owner } } };
    vi.spyOn(plugin, "openSubscriptions").mockResolvedValue(leaf as never);
    await plugin.openAddSubscriptionModal();
    expect(openModalInDocument).toHaveBeenCalledWith(expect.any(Function), owner, "subscription-add");
  });

  it("continues registering the plugin when startup cleanup cannot be saved", async () => {
    notices.reset();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() }));
    const plugin = lifecyclePlugin();
    plugin.loadData = async () => ({
      customCurrencies: [
        {
          code: "TOK",
          label: "TOK",
          scale: 0,
          source: "custom",
          isArchived: true,
        },
      ],
    });
    plugin.saveData = async () => {
      throw new Error("disk full");
    };

    await expect(plugin.onload()).resolves.toBeUndefined();

    expect(plugin.registeredViewTypes).toEqual(["subscription-calculator-view"]);
    expect(notices.messages).toEqual(["Saved-data cleanup failed"]);
    expect(error).toHaveBeenCalledWith(
      "Failed to clean up saved subscription data:",
      expect.any(Error)
    );
  });

  it("registers unload durability and removes handlers and listeners during cleanup", async () => {
    const hostWindow = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
    vi.stubGlobal("window", hostWindow);
    const plugin = lifecyclePlugin();
    await plugin.onload();
    const loadedStore = plugin.store;
    if (!loadedStore) throw new Error("store must exist after a supported startup");
    const flush = vi.spyOn(loadedStore, "flushDisableGracePeriods").mockResolvedValue(undefined);
    const dispose = vi.spyOn(loadedStore, "dispose");
    hostWindow.dispatchEvent(new Event("beforeunload"));
    expect(flush).toHaveBeenCalledOnce();
    plugin.onunload();
    expect(flush).toHaveBeenCalledTimes(2);
    plugin.runRegisteredCleanups();
    expect(dispose).toHaveBeenCalledOnce();
    expect(plugin.cliHandlers.size).toBe(0);
    hostWindow.dispatchEvent(new Event("beforeunload"));
    expect(flush).toHaveBeenCalledTimes(2);
    plugin.runRegisteredCleanups();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("creates no MCP server when startup is blocked", async () => {
    const plugin = lifecyclePlugin();
    plugin.loadData = async () => { throw new Error("EBUSY"); };
    notices.reset();

    await expect(plugin.onload()).rejects.toMatchObject({ code: "DATA_READ_FAILED" });

    expect((plugin as unknown as { mcp: unknown }).mcp).toBeNull();
    expect(() => plugin.onunload()).not.toThrow();
  });

  it("refuses to overwrite a future-schema data.json at the persisted boundary during startup", async () => {
    notices.reset();
    const { file, cleanup } = await writeTempDataJson(FUTURE_DATA_JSON);
    try {
      const plugin = lifecyclePlugin();
      plugin.manifest.dir = ".test-config/plugins/renamed-folder";
      plugin.loadData = async () => JSON.parse(await readFile(file, "utf8")) as unknown;
      plugin.saveData = async (data) => {
        await writeFile(file, JSON.stringify(data, null, 2) + "\n");
      };

      await expect(plugin.onload()).rejects.toBeInstanceOf(StoredDataCompatibilityError);
      expect(notices.messages).toEqual([
        expect.stringContaining(".test-config/plugins/renamed-folder/data.json"),
      ]);

      expect(await readFile(file, "utf8")).toBe(FUTURE_DATA_JSON);
      expect(plugin.store).toBeUndefined();
      expect(plugin.registeredViewTypes).toEqual([]);
      expect(plugin.cliHandlers.size).toBe(0);
      expect(() => plugin.onunload()).not.toThrow();
    } finally {
      await cleanup();
    }
  });

  it("fails closed when loadData rejects at startup", async () => {
    notices.reset();
    const plugin = lifecyclePlugin();
    delete plugin.manifest.dir;
    plugin.loadData = async () => {
      throw new Error("EBUSY read failure");
    };

    await expect(plugin.onload()).rejects.toMatchObject({ code: "DATA_READ_FAILED" });
    expect(notices.messages).toEqual([
      expect.stringContaining(".test-config/plugins/subscription-calculator/data.json"),
    ]);
    expect(plugin.store).toBeUndefined();
    expect(plugin.registeredViewTypes).toEqual([]);
    expect(plugin.cliHandlers.size).toBe(0);
    expect(() => plugin.onunload()).not.toThrow();
  });

  it("latches blocked when a future file appears before a normal save, preserving disk bytes", async () => {
    notices.reset();
    const legacy = JSON.stringify(
      { settings: { defaultCurrency: "USD" }, subscriptions: [] },
      null,
      2
    ) + "\n";
    {
      let disk = legacy;
      let loadCalls = 0;
      const plugin = lifecyclePlugin();
      plugin.loadData = async () => {
        loadCalls += 1;
        return JSON.parse(disk) as unknown;
      };
      plugin.saveData = async (data) => {
        disk = JSON.stringify(data, null, 2) + "\n";
      };
      vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() }));
      await plugin.onload();
      const store = plugin.store as unknown as {
        updateSettings(mutation: (settings: never) => void): Promise<void>;
        getBlockedCompatibilityError(): unknown;
      };
      expect(store).toBeDefined();

      disk = FUTURE_DATA_JSON;
      await expect(store.updateSettings(() => undefined)).rejects.toMatchObject({
        code: "DATA_SCHEMA_UNSUPPORTED",
        observedVersion: 6,
      });
      expect(disk).toBe(FUTURE_DATA_JSON);
      expect(store.getBlockedCompatibilityError()).not.toBeNull();
      const loadsAtLatch = loadCalls;

      // Latched: later attempts rethrow without re-reading, re-saving or re-notifying.
      notices.reset();
      disk = legacy;
      await expect(store.updateSettings(() => undefined)).rejects.toMatchObject({
        code: "DATA_SCHEMA_UNSUPPORTED",
      });
      expect(loadCalls).toBe(loadsAtLatch);
      expect(notices.messages).toEqual([]);
      expect(disk).toBe(legacy);

      // Agent reads report the stable compatibility code instead of stale data.
      const reading = (plugin.store as unknown as { readSnapshot(): Promise<unknown> }).readSnapshot();
      const readError = await reading.then(() => null, (cause: unknown) => cause);
      expect(toAgentErrorDetail(readError, "list")).toMatchObject({ code: "DATA_SCHEMA_UNSUPPORTED" });

      plugin.onunload();
      expect(disk).toBe(legacy);
    }
  });

  it("fails closed and latches when loadData rejects during a runtime save", async () => {
    notices.reset();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() }));
    let failLoad = false;
    let written = false;
    const plugin = lifecyclePlugin();
    plugin.loadData = async () => {
      if (failLoad) throw new Error("EBUSY");
      return null;
    };
    plugin.saveData = async () => {
      written = true;
    };
    await plugin.onload();

    failLoad = true;
    const store = plugin.store as unknown as {
      updateSettings(mutation: (settings: never) => void): Promise<void>;
    };
    await expect(store.updateSettings(() => undefined)).rejects.toMatchObject({
      code: "DATA_READ_FAILED",
    });
    expect(written).toBe(false);
    await expect(store.updateSettings(() => undefined)).rejects.toMatchObject({
      code: "DATA_READ_FAILED",
    });
    expect(written).toBe(false);
  });

  it("keeps ordinary save failures non-latching", async () => {
    notices.reset();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() }));
    let failSave = true;
    let written = false;
    const plugin = lifecyclePlugin();
    plugin.loadData = async () => null;
    plugin.saveData = async () => {
      if (failSave) throw new Error("disk full");
      written = true;
    };
    await plugin.onload();
    const store = plugin.store as unknown as {
      updateSettings(mutation: (settings: never) => void): Promise<void>;
      getBlockedCompatibilityError(): unknown;
    };

    await expect(store.updateSettings(() => undefined)).rejects.toThrow("disk full");
    expect(store.getBlockedCompatibilityError()).toBeNull();

    failSave = false;
    await store.updateSettings(() => undefined);
    expect(written).toBe(true);
    expect(notices.messages).toEqual([]);
  });

  it("rejects startup when cleanup's fence read discovers a future file, registering nothing", async () => {
    notices.reset();
    const supported = JSON.stringify(
      {
        schemaVersion: 5,
        settings: { defaultCurrency: "USD" },
        customCurrencies: [
          { code: "CUSTOM_OLD1", label: "OLD", amountMarker: "o", scale: 0, source: "custom", isArchived: true },
        ],
        subscriptions: [],
      },
      null,
      2
    ) + "\n";
    const { file, cleanup } = await writeTempDataJson(supported);
    try {
      const plugin = lifecyclePlugin();
      let reads = 0;
      plugin.loadData = async () => {
        const raw = await readFile(file, "utf8");
        reads += 1;
        if (reads === 1) {
          // External writer wins the race between the initial load and the
          // cleanup save's fence read; both reads hit the real temp file.
          await writeFile(file, FUTURE_DATA_JSON);
        }
        return JSON.parse(raw) as unknown;
      };
      plugin.saveData = async (data) => {
        await writeFile(file, JSON.stringify(data, null, 2) + "\n");
      };
      vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout: vi.fn(), clearTimeout: vi.fn() }));

      await expect(plugin.onload()).rejects.toMatchObject({ code: "DATA_SCHEMA_UNSUPPORTED" });

      expect(await readFile(file, "utf8")).toBe(FUTURE_DATA_JSON);
      // The store exists (cleanup runs after construction) but must be latched
      // blocked, and startup must still reject with zero registrations.
      const store = plugin.store as unknown as {
        getBlockedCompatibilityError(): unknown;
      };
      expect(store.getBlockedCompatibilityError()).not.toBeNull();
      expect(plugin.registeredViewTypes).toEqual([]);
      expect(plugin.cliHandlers.size).toBe(0);
      expect(notices.messages).toHaveLength(1);
      expect(String(notices.messages[0])).toContain("Subscription Calculator");
      expect(() => plugin.onunload()).not.toThrow();
    } finally {
      await cleanup();
    }
  });
});
