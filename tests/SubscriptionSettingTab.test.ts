// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App as ObsidianApp } from "obsidian";
import type SubscriptionCalculatorPlugin from "../src/main";
import type { BackupImportReport } from "../src/data/backup";
import { SubscriptionSettingTab } from "../src/settings/SubscriptionSettingTab";
import { StoredDataCompatibilityError } from "../src/data/dataCompatibility";
import { createDefaultData } from "../src/data/defaultData";
import { DataBackedCurrencyRegistry } from "../src/money/CurrencyRegistry";
import { App, Notice, Setting, SettingPage, changeInput, findButton, resetObsidianDom } from "./helpers/obsidianDom";
import { deferred } from "./helpers/deferred";
vi.mock("obsidian", () => import("./helpers/obsidianDom"));
interface Definition {
  name?: string; heading?: string; type?: string;
  control?: { key?: string; type?: string; options?: Record<string, string> };
  items?: Definition[]; page?: () => SettingPage;
  action?: () => void; addItem?: { name: string; action: () => void }; emptyState?: string;
  render?: (setting: Setting, group: unknown) => void;
}
function createPlugin() {
  const data = createDefaultData();
  return { data, currencyRegistry: new DataBackedCurrencyRegistry(() => data.settings.defaultCurrency, () => data.customCurrencies),
    store: {
      addCustomCurrency: vi.fn().mockResolvedValue(undefined), deleteCustomCurrency: vi.fn().mockResolvedValue(undefined),
      isCurrencyUsed: vi.fn(() => false), refreshAllIcons: vi.fn().mockResolvedValue({ refreshed: 1, failed: 0, skipped: 0 }),
      updateCustomCurrency: vi.fn().mockResolvedValue(undefined),
      updateSettings: vi.fn(async (mutation: (settings: typeof data.settings) => void) => mutation(data.settings)),
    },
    exportBackupJson: vi.fn(async () => '{"format":"backup"}'),
    restoreBackupJson: vi.fn(async (_text: string, _confirmRestore: (report: BackupImportReport) => boolean) => ({ subscriptions: { imported: 1, skipped: 0 }, customCurrencies: { imported: 0, skipped: 0 } })),
  };
}
function setup(plugin = createPlugin()) {
  const tab = new SubscriptionSettingTab(new App() as unknown as ObsidianApp, plugin as unknown as SubscriptionCalculatorPlugin);
  const definitions = tab.getSettingDefinitions() as unknown as Definition[];
  function find(name: string, items = definitions): Definition {
    for (const item of items) {
      if (item.name === name || item.heading === name) return item;
      if (item.items) { try { return find(name, item.items); } catch { /* search sibling */ } }
    }
    throw new Error(`Definition not found: ${name}`);
  }
  const render = (name: string) => { const definition = find(name); definition.render!(new Setting(tab.containerEl).setName(name), {}); return findButton(tab.containerEl, name === "Refresh all icons" ? "Refresh all" : name === "Export backup" ? "Export JSON" : "Restore JSON"); };
  return { plugin, tab, find, render };
}
function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Expected text blob"));
    reader.onerror = () => reject(reader.error ?? new Error("Unable to read blob"));
    reader.readAsText(blob);
  });
}
describe("SubscriptionSettingTab", () => {
  it("shows both archived and used indicators for the same currency", () => {
    const plugin = createPlugin();
    plugin.data.customCurrencies.push({ code: "TOK", label: "TOK", scale: 2, source: "custom", isArchived: true });
    plugin.store.isCurrencyUsed.mockReturnValue(true);
    const { find } = setup(plugin);
    const row = find("Custom currencies").items![0].items![0] as Definition & { desc: string };
    expect(row.desc).toContain("Archived"); expect(row.desc).toContain("Used by subscriptions");
  });
  beforeEach(resetObsidianDom);
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("uses a native currency list and opens the shared Add/Edit form from its actions", async () => {
    const plugin = createPlugin();
    plugin.data.customCurrencies.push({ code: "TOK", label: "TOK", amountMarker: "¤", scale: 2, source: "custom" });
    const { find, tab } = setup(plugin);
    const update = vi.spyOn(tab, "update");
    const list = find("Custom currencies").items![0];
    expect(list.type).toBe("list"); expect(list.emptyState).toContain("No custom currencies");
    expect(tab.containerEl.querySelector("input")).toBeNull();
    list.addItem!.action();
    const label = document.querySelector<HTMLInputElement>('input[aria-label="Currency label"]')!;
    changeInput(label, "PTS"); findButton(document.body, "Add currency").click();
    await vi.waitFor(() => expect(plugin.store.addCustomCurrency).toHaveBeenCalledWith({ label: "PTS", amountMarker: "", scale: 2 }));
    await vi.waitFor(() => expect(label.isConnected).toBe(false));
    list.items![0].action!();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Currency label"]')!.value).toBe("TOK");
    findButton(document.body, "Save").click();
    await vi.waitFor(() => expect(plugin.store.updateCustomCurrency).toHaveBeenCalledWith("TOK", { label: "TOK", amountMarker: "¤", scale: 2 }));
    expect(update).toHaveBeenCalledTimes(2);
  });
  it("publishes declarative controls, backup group and Custom currencies page", () => {
    const { find } = setup();
    expect(find("Open subscriptions in").control).toMatchObject({ key: "openMode", type: "dropdown" });
    expect(find("Default currency").control).toMatchObject({ key: "defaultCurrency", type: "dropdown" });
    expect(find("Default currency").control?.options?.USD).toBe("USD $");
    expect(find("Custom currencies").type).toBe("page"); expect(find("Backup and restore").type).toBe("group");
  });
  it("reads/writes every declarative control through the store and refreshes", async () => {
    const { tab, plugin } = setup(); const update = vi.spyOn(tab, "update");
    const cases = [["openMode", "main-tab"], ["defaultCurrency", "EUR"], ["moneyDisplayPrecision", true], ["floatingYearlyTotal", true], ["faviconProvider", "none"], ["confirmBeforeDelete", false]] as const;
    for (const [key, value] of cases) { await tab.setControlValue(key, value); expect(tab.getControlValue(key)).toBe(value); }
    expect(plugin.data.settings.moneyDisplayPrecision).toBe(1); expect(plugin.store.updateSettings).toHaveBeenCalledTimes(cases.length); expect(update).toHaveBeenCalledTimes(cases.length);
  });
  it("refreshes and reports settings save failure without changing saved data", async () => {
    const { tab, plugin } = setup(); const update = vi.spyOn(tab, "update");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    plugin.store.updateSettings.mockRejectedValueOnce(new Error("disk full"));
    await tab.setControlValue("defaultCurrency", "EUR");
    expect(plugin.data.settings.defaultCurrency).toBe("USD"); expect(Notice.messages).toContain("Failed to save setting"); expect(update).toHaveBeenCalledOnce();
  });
  it("Refresh all disables while pending and when provider is disabled", async () => {
    const { render, plugin, tab } = setup(); const fetching = deferred<{ refreshed: number; failed: number; skipped: number }>();
    plugin.store.refreshAllIcons.mockImplementationOnce(() => fetching.promise);
    const button = render("Refresh all icons"); button.click(); button.click();
    expect(button.disabled).toBe(true); expect(button.textContent).toBe("Refreshing…"); expect(plugin.store.refreshAllIcons).toHaveBeenCalledOnce();
    fetching.resolve({ refreshed: 1, failed: 0, skipped: 0 });
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(button.textContent).toBe("Refresh all");
    plugin.data.settings.faviconProvider = "none"; tab.containerEl.empty();
    expect(render("Refresh all icons").disabled).toBe(true);
  });
  it("waits for async export and reports failure without creating another download", async () => {
    const { render, plugin } = setup(); const exporting = deferred<string>(); plugin.exportBackupJson.mockImplementationOnce(() => exporting.promise);
    const createObjectURL = vi.fn((_blob: Blob) => "blob:backup");
    const NativeURL = window.URL;
    vi.stubGlobal("URL", Object.assign(class extends NativeURL {}, { createObjectURL, revokeObjectURL: vi.fn() }));
    const linkClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const button = render("Export backup"); button.click(); expect(createObjectURL).not.toHaveBeenCalled();
    exporting.resolve('{"format":"backup"}');
    await vi.waitFor(() => expect(linkClick).toHaveBeenCalledOnce());
    expect(await readBlob(createObjectURL.mock.calls[0][0])).toBe('{"format":"backup"}');
    expect(Notice.messages).toContain("Backup downloaded");
    plugin.exportBackupJson.mockRejectedValueOnce(new Error("Read failed")); vi.spyOn(console, "error").mockImplementation(() => undefined);
    button.click(); await vi.waitFor(() => expect(Notice.messages).toContain("Failed to download backup"));
    expect(createObjectURL).toHaveBeenCalledOnce();
  });
  it("opens a detached Restore file chooser and updates controls after its selected file restores", async () => {
    const { render, tab, plugin } = setup(); const update = vi.spyOn(tab, "update");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const chooserClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    const button = render("Restore backup"); button.click();
    expect(chooserClick).toHaveBeenCalledOnce();
    const input = chooserClick.mock.contexts[0] as HTMLInputElement;
    expect(input.type).toBe("file"); expect(input.accept).toBe("application/json,.json"); expect(input.isConnected).toBe(false);
    const file = new File(["{}"], "backup.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => "{}" });
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(plugin.restoreBackupJson).toHaveBeenCalledOnce();
    const preview: BackupImportReport = { subscriptions: { imported: 1, skipped: 0 }, customCurrencies: { imported: 0, skipped: 0 } };
    expect(plugin.restoreBackupJson.mock.calls[0][1](preview)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false); expect(button.textContent).toBe("Restore JSON");
  });
  it("does not duplicate the central compatibility notice or spam latched attempts", async () => {
    const { tab, plugin } = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const compat = new StoredDataCompatibilityError(
      "DATA_SCHEMA_UNSUPPORTED",
      "Subscription Calculator found subscription data saved with data schema 6.",
      6
    );
    // Transition attempt: the plugin fence shows the central notice, then the
    // caller catch runs. The caller must not add a second notice.
    plugin.store.updateSettings.mockImplementationOnce(async () => {
      new Notice(compat.message);
      throw compat;
    });
    await tab.setControlValue("defaultCurrency", "EUR");
    expect(Notice.messages).toEqual([compat.message]);

    // Latched attempt: neither a new central notice nor a caller notice.
    plugin.store.updateSettings.mockRejectedValue(compat);
    await tab.setControlValue("defaultCurrency", "GBP");
    expect(Notice.messages).toEqual([compat.message]);
  });
  it("reports a blocked bulk icon refresh with the central notice only, no summary or fallback", async () => {
    const { render, plugin } = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const compat = new StoredDataCompatibilityError(
      "DATA_SCHEMA_UNSUPPORTED",
      "Subscription Calculator found subscription data saved with data schema 6.",
      6
    );
    // The fence latch fires the central notice, then the batch stops with the
    // typed error; the Settings caller must not add any notice of its own.
    plugin.store.refreshAllIcons.mockImplementationOnce(async () => {
      new Notice(compat.message);
      throw compat;
    });
    const button = render("Refresh all icons");
    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(Notice.messages).toEqual([compat.message]);
    expect(button.textContent).toBe("Refresh all");
  });
});

describe("AI agents (MCP) settings", () => {
  beforeEach(resetObsidianDom);
  function fakeController(requireToken = false, tokenExists = requireToken) {
    let status: { state: string; port?: number; url?: string; message?: string } = { state: "off" };
    const listeners = new Set<() => void>();
    return {
      getConfig: vi.fn(() => ({ enabled: false, port: 27250, requireToken, vaultKey: "abcd" })),
      setRequireToken: vi.fn((required: boolean) => { requireToken = required; }),
      hasToken: vi.fn(() => tokenExists || requireToken),
      getStatus: vi.fn(() => status),
      getUrl: vi.fn(() => "http://127.0.0.1:27250/mcp"),
      getToken: vi.fn(() => "token-value-0123456789"),
      subscribe: vi.fn((listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }),
      setEnabled: vi.fn(async () => undefined),
      setPort: vi.fn(async () => undefined),
      regenerateToken: vi.fn(() => "new-token"),
      emit(next: typeof status) { status = next; for (const listener of listeners) listener(); },
      listeners,
    };
  }

  function setupWithMcp(requireToken = false, tokenExists = requireToken) {
    const controller = fakeController(requireToken, tokenExists);
    const plugin = Object.assign(createPlugin(), { mcp: controller });
    const result = setup(plugin);
    const renderSetting = (name: string) => {
      const setting = new Setting(result.tab.containerEl).setName(name);
      result.find(name).render!(setting, {});
      return setting;
    };
    return { ...result, controller, renderSetting };
  }

  afterEach(async () => {
    const { Platform } = await import("./helpers/obsidianDom");
    Platform.isDesktop = true;
  });

  it("is hidden off desktop and without a controller", async () => {
    const { Platform } = await import("./helpers/obsidianDom");
    expect(() => setup().find("AI agents (MCP)")).toThrow();
    Platform.isDesktop = false;
    expect(() => setupWithMcp().find("AI agents (MCP)")).toThrow();
  });

  it("enables the server from the toggle and re-renders", async () => {
    const { tab, controller, renderSetting } = setupWithMcp();

    const setting = renderSetting("Enable MCP server");
    const toggle = setting.toggles[0].toggleEl;
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect((tab as unknown as { updateCalls: number }).updateCalls).toBe(1));
    expect(controller.setEnabled).toHaveBeenCalledWith(true);
  });

  it("shows live status and drops its listener when the tab hides", () => {
    const { tab, controller, renderSetting } = setupWithMcp();

    const setting = renderSetting("Status");
    controller.emit({ state: "listening", port: 27250, url: "http://127.0.0.1:27250/mcp" });

    expect(setting.descEl.textContent).toBe("Listening on http://127.0.0.1:27250/mcp");
    tab.hide();
    expect(controller.listeners.size).toBe(0);
  });

  it("keeps a single status listener across repeated renders and definition reads", () => {
    const { tab, controller, renderSetting } = setupWithMcp();

    renderSetting("Status");
    tab.getSettingDefinitions();
    const latest = renderSetting("Status");
    controller.emit({ state: "starting", port: 27250 });

    expect(controller.listeners.size).toBe(1);
    expect(latest.descEl.textContent).toBe("Starting on port 27250…");
  });

  it("applies only a valid port", async () => {
    const { tab, controller, renderSetting } = setupWithMcp();
    const setting = renderSetting("Port");
    const input = setting.controlEl.querySelector("input")!;

    changeInput(input, "80");
    findButton(tab.containerEl, "Apply").click();
    expect(controller.setPort).not.toHaveBeenCalled();
    expect(Notice.messages).toContain("Enter a port between 1024 and 65535.");

    changeInput(input, "28000");
    findButton(tab.containerEl, "Apply").click();
    await vi.waitFor(() => expect(controller.setPort).toHaveBeenCalledWith(28000));
  });

  function stubClipboard() {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(window.navigator, "clipboard", { value: { writeText }, configurable: true });
    return writeText;
  }

  it("copies official commands and the common block without a token, hiding token controls", async () => {
    const writeText = stubClipboard();
    const { tab, controller, renderSetting, find } = setupWithMcp(false);
    renderSetting("Connect an agent");

    findButton(tab.containerEl, "Claude Code").click();
    findButton(tab.containerEl, "Codex").click();
    findButton(tab.containerEl, "Other agents").click();
    findButton(tab.containerEl, "URL").click();

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(4));
    expect(writeText.mock.calls.map(([text]) => text)).toEqual([
      "claude mcp add --transport http subscriptions-calculator http://127.0.0.1:27250/mcp",
      "codex mcp add subscriptions-calculator --url http://127.0.0.1:27250/mcp",
      expect.stringContaining("\"mcpServers\""),
      "http://127.0.0.1:27250/mcp",
    ]);
    expect(Notice.messages).toContain("Codex command copied. Run it in a terminal.");
    expect(controller.getToken).not.toHaveBeenCalled();
    expect(() => findButton(tab.containerEl, "Token")).toThrow();
    expect(() => find("Regenerate token")).toThrow();
  });

  it("copies token-bearing setups, a Codex config block and the token without rendering it", async () => {
    const writeText = stubClipboard();
    const { tab, renderSetting } = setupWithMcp(true);
    renderSetting("Connect an agent");

    findButton(tab.containerEl, "Claude Code").click();
    findButton(tab.containerEl, "Codex").click();
    findButton(tab.containerEl, "Token").click();

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(3));
    expect(writeText).toHaveBeenNthCalledWith(1, expect.stringContaining("--header \"Authorization: Bearer token-value-0123456789\""));
    expect(writeText).toHaveBeenNthCalledWith(2, expect.stringContaining("[mcp_servers.subscriptions-calculator]"));
    expect(writeText).toHaveBeenNthCalledWith(3, "token-value-0123456789");
    expect(Notice.messages).toContain("Codex config copied. Add it to ~/.codex/config.toml.");
    expect(tab.containerEl.textContent).not.toContain("token-value-0123456789");
  });

  it("copies setups for the live requirement, not the one at render time", async () => {
    const writeText = stubClipboard();
    const { tab, controller, renderSetting } = setupWithMcp(false);
    renderSetting("Connect an agent");

    controller.setRequireToken(true);
    findButton(tab.containerEl, "Claude Code").click();

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Bearer token-value-0123456789"));
  });

  it("offers Regenerate while the requirement is off if a token was handed out earlier", () => {
    const { tab, controller, renderSetting } = setupWithMcp(false, true);

    renderSetting("Regenerate token");
    findButton(tab.containerEl, "Regenerate").click();

    expect(controller.regenerateToken).toHaveBeenCalledOnce();
  });

  it("switches the token requirement and re-renders", () => {
    const { tab, controller, renderSetting } = setupWithMcp(false);

    const toggle = renderSetting("Require access token").toggles[0].toggleEl;
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));

    expect(controller.setRequireToken).toHaveBeenCalledWith(true);
    expect((tab as unknown as { updateCalls: number }).updateCalls).toBe(1);
  });

  it("regenerates the token on request", () => {
    const { tab, controller, renderSetting } = setupWithMcp(true);
    renderSetting("Regenerate token");

    findButton(tab.containerEl, "Regenerate").click();

    expect(controller.regenerateToken).toHaveBeenCalledOnce();
    expect(Notice.messages).toContain("Access token regenerated. Update connected agents.");
  });
});
