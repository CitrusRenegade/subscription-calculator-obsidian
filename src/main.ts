import { Notice, Platform, Plugin, WorkspaceLeaf } from "obsidian";
import { createAgentOperations } from "./agent/operations";
import { VIEW_TYPE_SUBSCRIPTIONS } from "./constants";
import { SubscriptionStore } from "./data/SubscriptionStore";
import type { BackupImportReport } from "./data/backup";
import {
  StoredDataCompatibilityError,
  classifyStoredPluginData,
  compatibilityErrorFor,
} from "./data/dataCompatibility";
import { migratePluginData } from "./data/migrations";
import { IconService } from "./icons/IconService";
import { McpServerController } from "./mcp/McpServerController";
import { DataBackedCurrencyRegistry } from "./money/CurrencyRegistry";
import { SubscriptionSettingTab } from "./settings/SubscriptionSettingTab";
import type { PluginData } from "./types";
import { AddSubscriptionModal } from "./ui/AddSubscriptionModal";
import { SubscriptionsView } from "./ui/SubscriptionsView";
import { openModalInDocument } from "./ui/components/openModalInDocument";

export default class SubscriptionCalculatorPlugin extends Plugin {
  data!: PluginData;
  currencyRegistry!: DataBackedCurrencyRegistry;
  iconService!: IconService;
  store!: SubscriptionStore;
  /** Agent (MCP) server lifecycle; exists once startup passed the compatibility checks. */
  mcp: McpServerController | null = null;
  /**
   * Latched ready -> blocked compatibility failure. Startup blocks before any
   * construction or registration; a later detection at the final persistence
   * boundary latches here and in the store, and never falls back to defaults.
   */
  private compatibilityError: StoredDataCompatibilityError | null = null;

  async onload(): Promise<void> {
    let stored: unknown;
    try {
      stored = await this.loadData();
    } catch (error) {
      throw this.blockStartup(
        new StoredDataCompatibilityError(
          "DATA_READ_FAILED",
          this.compatibilityMessage(
            `${(error as Error | undefined)?.message ?? "unknown error"}`,
            true
          ),
          null,
          error
        )
      );
    }
    const compat = compatibilityErrorFor(
      classifyStoredPluginData(stored),
      this.pluginDataPath(),
      "Subscription Calculator"
    );
    if (compat) {
      throw this.blockStartup(compat);
    }

    this.data = migratePluginData(stored);
    this.currencyRegistry = new DataBackedCurrencyRegistry(
      () => this.data.settings.defaultCurrency,
      () => this.data.customCurrencies
    );
    this.iconService = new IconService(
      this.data,
      () => this.data.settings.faviconProvider
    );
    this.store = new SubscriptionStore(
      this.data,
      this.currencyRegistry,
      this.iconService,
      () => this.savePluginData()
    );
    try {
      await this.store.cleanupUnusedArchivedCustomCurrencies();
    } catch (error) {
      if (error instanceof StoredDataCompatibilityError) {
        // A compatibility block discovered by the cleanup save is not an
        // ordinary cleanup failure: startup must reject before registration
        // (the boundary already latched and notified exactly once).
        throw error;
      }
      console.error("Failed to clean up saved subscription data:", error);
      new Notice("Saved-data cleanup failed");
    }

    this.registerView(
      VIEW_TYPE_SUBSCRIPTIONS,
      (leaf) =>
        new SubscriptionsView(
          leaf,
          this.store,
          this.currencyRegistry,
          this.iconService,
          () => this.data.settings
        )
    );

    this.mcp = new McpServerController({
      host: this.app,
      createOps: () => createAgentOperations(this.store, this.currencyRegistry),
      version: this.manifest.version,
      notify: (message) => new Notice(message),
    });

    this.addSettingTab(new SubscriptionSettingTab(this.app, this));

    this.addRibbonIcon("receipt-text", "Open subscriptions", () => {
      void this.openSubscriptions();
    });

    this.addCommand({
      id: "open-subscriptions",
      name: "Open subscriptions",
      callback: () => {
        void this.openSubscriptions();
      },
    });

    this.addCommand({
      id: "add-subscription",
      name: "Add subscription",
      callback: () => {
        void this.openAddSubscriptionModal();
      },
    });

    this.registerDomEvent(window, "beforeunload", () => {
      void this.store
        .flushDisableGracePeriods()
        .catch((e) => console.error("Failed to save delayed subscription changes:", e));
    });

    this.register(() => this.store.dispose());
    // Registered after the store, so cleanup releases the socket before disposal.
    const mcp = this.mcp;
    this.register(() => mcp.stopNow());
    if (Platform.isDesktop) {
      // Not awaited: an enabled server must never delay plugin load.
      void mcp.applyConfig().catch((error) => console.error("Failed to start the MCP server:", error));
    }
  }

  onunload(): void {
    this.mcp?.stopNow();
    // Startup can stop before the store exists (blocked compatibility path);
    // the host still calls onunload, so it must be safe with nothing built.
    if (!this.store) return;
    void this.store
      .flushDisableGracePeriods()
      .catch((e) => console.error("Failed to save delayed subscription changes:", e));
  }

  /**
   * The single final persistence boundary. Every store write funnels through
   * here, so the fresh-read fence (proven by the host experiment: loadData
   * re-reads the disk each call) checks the persisted file before the host
   * save. Unsupported/invalid/unreadable data latches ready -> blocked and
   * preserves the on-disk bytes; it is never treated as empty or fresh data.
   * An ordinary saveData failure keeps its existing non-latching semantics,
   * and an already-entered host save cannot be canceled by this check.
   */
  async savePluginData(): Promise<void> {
    if (this.compatibilityError) throw this.compatibilityError;
    let persisted: unknown;
    try {
      persisted = await this.loadData();
    } catch (error) {
      const compat = new StoredDataCompatibilityError(
        "DATA_READ_FAILED",
        this.compatibilityMessage(
          `${(error as Error | undefined)?.message ?? "unknown error"}`,
          true
        ),
        null,
        error
      );
      this.latchCompatibilityBlock(compat);
      throw compat;
    }
    const compat = compatibilityErrorFor(
      classifyStoredPluginData(persisted),
      this.pluginDataPath(),
      "Subscription Calculator"
    );
    if (compat) {
      this.latchCompatibilityBlock(compat);
      throw compat;
    }
    await this.saveData(this.data);
  }

  private pluginDataPath(): string {
    const pluginDir = this.manifest.dir ??
      `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return `${pluginDir}/data.json`;
  }

  /** One actionable message builder for every compatibility failure. */
  private compatibilityMessage(detail: string, isReadFailure: boolean): string {
    const dataPath = this.pluginDataPath();
    const recovery = `Update Subscription Calculator, or first restore or replace ${dataPath} outside the plugin, then reload it.`;
    if (isReadFailure) {
      return `Subscription Calculator could not read its saved data (${detail}), so nothing will be written over it. ${recovery}`;
    }
    return `Subscription Calculator cannot save over incompatible saved data (${detail}). ${recovery}`;
  }

  /**
   * Startup quarantine: one console diagnostic and one actionable Notice, then
   * a rejected onload. Nothing was constructed or registered before this, so
   * no partial registrations can leak and no cleanup save can run.
   */
  private blockStartup(error: StoredDataCompatibilityError): StoredDataCompatibilityError {
    console.error("Subscription Calculator startup blocked:", error.message);
    new Notice(error.message);
    return error;
  }

  /**
   * Runtime quarantine: latches the instance once, notifies the user once,
   * and flips the store into its blocked state. Later attempts rethrow the
   * same typed error without re-reading, re-notifying, or re-latching.
   */
  private latchCompatibilityBlock(error: StoredDataCompatibilityError): void {
    if (!this.compatibilityError) {
      this.compatibilityError = error;
      console.error("Subscription Calculator blocked further writes:", error.message);
      new Notice(error.message);
    }
    this.store?.blockForIncompatibleData(this.compatibilityError);
  }

  exportBackupJson(): Promise<string> {
    return this.store.exportBackupJson();
  }

  async restoreBackupJson(
    text: string,
    confirmRestore: (report: BackupImportReport) => boolean
  ): Promise<BackupImportReport | null> {
    return this.store.restoreBackupJson(text, confirmRestore);
  }

  async openAddSubscriptionModal(): Promise<void> {
    const leaf = await this.openSubscriptions();
    if (!leaf) return;
    openModalInDocument(() => new AddSubscriptionModal(
      this.app,
      this.store,
      this.currencyRegistry,
      this.data.settings.defaultCurrency,
      { iconService: this.iconService, getProvider: () => this.data.settings.faviconProvider }
    ), leaf.view.containerEl.ownerDocument, "subscription-add");
  }

  async openSubscriptions(): Promise<WorkspaceLeaf | null> {
    const existingLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_SUBSCRIPTIONS)[0];
    if (existingLeaf) {
      this.app.workspace.setActiveLeaf(existingLeaf, { focus: true });
      return existingLeaf;
    }

    const leaf = this.getTargetLeaf();
    if (!leaf) {
      new Notice("Unable to open subscriptions view");
      return null;
    }
    await leaf.setViewState({ type: VIEW_TYPE_SUBSCRIPTIONS, active: true });
    if (this.data.settings.openMode === "right-sidebar") {
      this.app.workspace.rightSplit.expand();
    }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    return leaf;
  }

  private getTargetLeaf(): WorkspaceLeaf | null {
    if (this.data.settings.openMode === "right-sidebar") {
      return this.app.workspace.getRightLeaf(false);
    }
    return this.app.workspace.getLeaf(true);
  }
}
