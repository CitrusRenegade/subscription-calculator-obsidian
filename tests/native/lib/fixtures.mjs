// Suite-owned fixtures driven through the real UI (locator clicks, selects, keyboard).
// Every created subscription/currency and every restored setting is recorded and undone
// in restore(); cleanup runs even after scenario failure. No store or handler calls.
//
// Page-side snippets are source strings: they run inside the Obsidian renderer.
// app.setting open/close and leaf detach are navigation/cleanup setup only, never a
// tested behavior.
import { setTimeout as sleep } from "node:timers/promises";
import { bounded, DEFAULT_CLEANUP_STEP_TIMEOUT_MS, DEFAULT_EVAL_TIMEOUT_MS, RawEffectLedger } from "./limits.mjs";
import { readVaultData, waitForKnownSaveData, waitForVaultData } from "./probes.mjs";
import { ScenarioBlocked } from "./steps.mjs";

const MODAL_TIMEOUT = 6000;

const CLOSE_SETTINGS_SOURCE = `(() => {
    try { app.setting.close(); } catch (error) { /* settings may already be closed */ }
  })()
`;

const OPEN_SETTINGS_SOURCE = `(() => {
    app.setting.open();
  })()
`;

// Identity of a candidate settings popout: the popout page exposes no app global
// and no usable opener, so ownership is proven with a unique temporary marker
// property assigned through the main page's own app.setting.popout.win reference
// (the main page is validated to this exact vault and plugin by the connector).
// The candidate page that observes the marker IS that window; titles are never
// trusted and the marker is always cleared again.
const CLAIM_SETTINGS_MARKER_SOURCE = `(() => {
    const win = app.setting?.popout?.win;
    if (!win || win.closed) return { ok: false, error: 'no open settings popout' };
    const marker = 'subcalc-settings-owner-' + Math.random().toString(36).slice(2);
    try { win.__subcalcSettingsOwner = marker; } catch (error) { return { ok: false, error: String(error) }; }
    return { ok: true, marker };
  })()
`;

const CLEAR_SETTINGS_MARKER_MAIN_SOURCE = `(() => {
    const win = app.setting?.popout?.win;
    if (!win || win.closed) return true;
    try { delete win.__subcalcSettingsOwner; } catch (error) { return false; }
    return !Object.prototype.hasOwnProperty.call(win, '__subcalcSettingsOwner');
  })()
`;

const READ_SETTINGS_MARKER_SOURCE = `(() => ({ marker: window.__subcalcSettingsOwner ?? null }))()
`;

const CLEAR_SETTINGS_MARKER_SOURCE = `(() => {
    try { delete window.__subcalcSettingsOwner; } catch (error) { return false; }
    return !Object.prototype.hasOwnProperty.call(window, '__subcalcSettingsOwner');
  })()
`;

const DETACH_VIEW_SOURCE = `(() => {
    const leaf = app.workspace.getLeavesOfType('subscription-calculator-view')[0];
    if (!leaf) return { ok: false, error: 'view leaf not found' };
    leaf.detach();
    return { ok: true };
  })()
`;

export class Fixtures {
  #cleanupAuthority = Symbol("fixture cleanup authority");

  /** @type{Array<{name: string, id: string|null}>} */
  createdSubscriptions = [];
  /** @type{Array<{label: string, displayLabel: string, code: string|null}>} */
  createdCurrencies = [];
  /** @type{Array<{name: string, key: string, from: boolean, to: boolean}>} */
  settingChanges = [];
  viewWasOpen = null;
  /** @type{{inspectable: boolean, mainPluginModal: boolean|null, settingsPopout: boolean|null}|null} */
  ownershipBaseline = null;

  constructor(page, config, cancel = null, effects = new RawEffectLedger(), {
    evalTimeoutMs = DEFAULT_EVAL_TIMEOUT_MS,
    cleanupTimeoutMs = DEFAULT_CLEANUP_STEP_TIMEOUT_MS,
  } = {}) {
    this.page = page;
    this.config = config;
    // A fixture instance belongs to one scenario. The runner gives each scenario
    // its own instance so a late continuation cannot inherit a later guard.
    this.cancel = cancel;
    this.effects = effects;
    this.evalTimeoutMs = evalTimeoutMs;
    this.cleanupTimeoutMs = cleanupTimeoutMs;
    this.restoring = false;
    this.activeMutations = new Set();
  }

  assertActive(authority = null) {
    if (this.restoring && authority === this.#cleanupAuthority) return;
    if (this.restoring || this.cancel?.cancelled) {
      throw new Error("scenario aborted or cleanup started; fixture mutation refused");
    }
  }

  async mutate(run, authority = null, { timeoutMs = null, label = "fixture UI mutation" } = {}) {
    this.assertActive(authority);
    const operation = Promise.resolve().then(() => {
      this.assertActive(authority);
      return run();
    });
    this.activeMutations.add(operation);
    const entry = this.effects.track(operation, label);
    operation.then(
      () => this.activeMutations.delete(operation),
      () => this.activeMutations.delete(operation)
    );
    return timeoutMs ? await this.effects.wait(entry, timeoutMs, label) : await operation;
  }

  // --- View ---

  async ensureViewOpen(authority = null) {
    this.assertActive(authority);
    if (this.viewWasOpen === null) {
      this.viewWasOpen = await this.page
        .locator(".subscription-calculator-add-card")
        .isVisible({ timeout: 1500 })
        .catch(() => false);
    }
    if (!(await this.page.locator(".subscription-calculator-add-card").isVisible().catch(() => false))) {
      this.assertActive(authority);
      await this.mutate(() => this.page.locator('.clickable-icon[aria-label="Open subscriptions"]').click(), authority);
      await this.page.locator(".subscription-calculator-add-card").waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
    }
  }

  cardLocator(name) {
    return this.page
      .locator(".subscription-calculator-card")
      .filter({ has: this.page.locator(".subscription-calculator-card-name", { hasText: name }) });
  }

  /**
   * Assert the modal's initial focus precondition. The focused element must be an
   * input inside THIS modal; unmet focus is Blocked, never a pass.
   */
  async expectInitialFocus(modal, expectedAria, context) {
    const focused = await bounded(
      modal.evaluate((element, expected) => {
        const active = element.ownerDocument.activeElement;
        return {
          inside: !!active && element.contains(active),
          tag: active?.tagName ?? null,
          aria: active?.getAttribute("aria-label") ?? null,
        };
      }, expectedAria),
      DEFAULT_EVAL_TIMEOUT_MS,
      "initial focus probe"
    );
    if (!(focused.inside && focused.tag === "INPUT" && focused.aria === expectedAria)) {
      throw new ScenarioBlocked(
        `${context} did not establish initial focus on "${expectedAria}" (focus: ${focused.tag}/${focused.aria ?? "none"}, inside modal: ${focused.inside})`
      );
    }
  }

  // --- Subscriptions ---

  /** Create a subscription through the Add dialog. */
  async addSubscription({ name, price, currency = "USD", period = "monthly", startDate = null, serviceUrl = null }) {
    this.assertActive();
    await this.ensureViewOpen();
    this.assertActive();
    await this.mutate(() => this.page.locator(".subscription-calculator-add-card").click());
    const modal = this.page.locator(".modal .subscription-calculator-modal");
    await modal.waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
    await this.expectInitialFocus(modal, "Name", "Add dialog");
    await this.mutate(() => modal.locator('input[aria-label="Name"]').fill(name));
    await this.mutate(() => modal.locator('input[aria-label="Price"]').fill(price));
    await this.mutate(() => modal.locator('select[aria-label="Currency"]').selectOption(currency));
    await this.mutate(() => modal.locator('select[aria-label="Billing period"]').selectOption(period));
    if (startDate) await this.mutate(() => modal.locator('input[aria-label="Start date"]').fill(startDate));
    if (serviceUrl) await this.mutate(() => modal.locator('input[aria-label="Service URL"]').fill(serviceUrl));
    // Register the fixture intent before the save so a successful write with a later
    // failed wait can never orphan the fixture; the id is reconciled afterwards.
    const registered = { name, id: null };
    this.assertActive();
    this.createdSubscriptions.push(registered);
    await this.mutate(() => modal.getByRole("button", { name: "Add", exact: true }).click());
    await modal.waitFor({ state: "hidden", timeout: MODAL_TIMEOUT });
    const saved = await waitForVaultData(
      this.config,
      (data) => data.subscriptions.some((item) => item.name === name),
      8000,
      `saved subscription "${name}"`
    );
    this.assertActive();
    registered.id = saved.data.subscriptions.find((item) => item.name === name)?.id ?? null;
    return { id: registered.id, name };
  }

  /**
   * Delete a subscription by name through the card's delete control, handling both
   * the confirmed and the unconfirmed path. Returns false only when the fixture is
   * truly absent from the UI and the persisted data.
   */
  async deleteSubscription(name, authority = null) {
    this.assertActive(authority);
    await this.ensureViewOpen(authority);
    let card = this.cardLocator(name);
    if (!(await card.isVisible().catch(() => false))) {
      const persisted = await readVaultData(this.config);
      if (!persisted.data.subscriptions.some((item) => item.name === name)) return false;
      // Visible-in-data but not in the view: give the view one render to catch up.
      await sleep(500);
      card = this.cardLocator(name);
      if (!(await card.isVisible().catch(() => false))) {
        throw new Error(`subscription "${name}" exists in data but has no card in the view`);
      }
    }
    this.assertActive(authority);
    await this.mutate(() => card.locator('[aria-label="Delete subscription"]').click(), authority);
    const confirm = this.page.locator(".modal").filter({ hasText: "Delete subscription?" });
    if (await confirm.isVisible({ timeout: 1500 }).catch(() => false)) {
      this.assertActive(authority);
      await this.mutate(() => confirm
        .locator(".subscription-calculator-discard-actions")
        .getByRole("button", { name: "Delete", exact: true })
        .click(), authority);
    }
    await card.waitFor({ state: "hidden", timeout: MODAL_TIMEOUT });
    await waitForVaultData(
      this.config,
      (data) => !data.subscriptions.some((item) => item.name === name),
      8000,
      `removal of "${name}"`
    );
    this.assertActive(authority);
    this.createdSubscriptions = this.createdSubscriptions.filter((item) => item.name !== name);
    return true;
  }

  // --- Settings (the settings window is a separate popout page in this build) ---

  /**
   * Record the dialog/window state that exists before this scenario acts. Observed
   * state is pre-existing: generic cleanup never adopts, cleans, or closes it, and
   * an uninspectable observation must block the scenario without UI dialog cleanup.
   */
  async recordOwnershipBaseline() {
    const baseline = { inspectable: true, mainPluginModal: null, settingsPopout: null };
    try {
      baseline.mainPluginModal = await bounded(
        this.page.locator(".modal .subscription-calculator-modal").isVisible(),
        this.evalTimeoutMs,
        "pre-scenario main-page dialog probe"
      );
    } catch {
      baseline.inspectable = false;
      this.ownershipBaseline = baseline;
      return baseline;
    }
    try {
      const claim = await this.effects.run(() => this.page.evaluate(CLAIM_SETTINGS_MARKER_SOURCE), "settings popout baseline");
      if (claim.ok) {
        // Existence is recorded, never adopted: clear the claim marker immediately.
        await this.effects.run(() => this.page.evaluate(CLEAR_SETTINGS_MARKER_MAIN_SOURCE), "settings marker clear");
        baseline.settingsPopout = true;
      } else if (claim.error === "no open settings popout") {
        baseline.settingsPopout = false;
      } else {
        baseline.inspectable = false;
      }
    } catch {
      baseline.inspectable = false;
    }
    this.ownershipBaseline = baseline;
    return baseline;
  }

  /** Find THIS vault's own settings popout, validated by marker identity. */
  async findOwnedSettingsPopout({ allowMissing = false } = {}) {
    const claim = await this.effects.run(() => this.page.evaluate(CLAIM_SETTINGS_MARKER_SOURCE), "settings popout claim");
    if (!claim.ok) {
      if (claim.error === "no open settings popout") return null;
      throw new Error(`cannot claim settings popout ownership: ${claim.error ?? "unknown error"}`);
    }
    let found = null;
    let inspectionError = null;
    for (const candidate of this.page.context().pages()) {
      if (candidate === this.page || candidate.isClosed()) continue;
      const read = await bounded(candidate.evaluate(READ_SETTINGS_MARKER_SOURCE), DEFAULT_EVAL_TIMEOUT_MS, "settings popout marker probe").catch(
        (error) => { inspectionError ??= error; return null; }
      );
      if (read?.marker === claim.marker) {
        found = candidate;
        break;
      }
    }
    // The marker is temporary: clear it through the main reference and, when a
    // page was found, on the popout itself (it may close between claim and clear).
    const markerProblems = [];
    try {
      const clearMain = await this.effects.run(
        () => this.page.evaluate(CLEAR_SETTINGS_MARKER_MAIN_SOURCE),
        "settings marker clear"
      );
      if (!clearMain) markerProblems.push("main window could not clear settings ownership marker");
    } catch (error) {
      markerProblems.push(`main window settings marker clear failed: ${error.message}`);
    }
    if (found) {
      try {
        if (!(await this.effects.run(() => found.evaluate(CLEAR_SETTINGS_MARKER_SOURCE), "settings marker clear"))) {
          markerProblems.push("settings popout could not clear its ownership marker");
        }
      } catch (error) {
        if (!found.isClosed()) markerProblems.push(`settings popout marker clear failed: ${error.message}`);
      }
    }
    if (markerProblems.length) throw new Error(markerProblems.join("; "));
    if (!found) {
      // allowMissing returns null ONLY for the confirmed no-open claim: a positive
      // claim with no attributable CDP page is unconfirmed, never absent.
      if (inspectionError) {
        throw new Error(`settings popout ownership could not be inspected: ${inspectionError.message}`);
      }
      throw new Error("settings popout exists but no owned CDP page could be verified");
    }
    return found;
  }

  async openSettings(authority = null) {
    this.assertActive(authority);
    // The recorded baseline decides first: a pre-existing window Blocks before any
    // dispatch, because the settings command would toggle that window closed and
    // its drafts cannot be re-opened afterwards.
    if (this.ownershipBaseline?.settingsPopout === true) {
      throw new ScenarioBlocked(
        "this vault already has a settings window open that this scenario did not open; it must stay untouched"
      );
    }
    // Known state next, but only for THIS vault's own settings window: the settings
    // command toggles an already-open window, and unrelated popouts are left alone.
    let existing;
    try {
      existing = await this.findOwnedSettingsPopout({ allowMissing: true });
    } catch (error) {
      // A positive ownership claim with no attributable page is unconfirmed, never
      // absent: fail closed instead of dispatching a toggle against that window.
      throw new ScenarioBlocked(`this vault's settings window state could not be confirmed: ${error.message}`);
    }
    if (existing && existing !== this.settingsPage) {
      // A window this run did not open: closing it would discard drafts the
      // scenario does not own, so the scenario is blocked instead.
      throw new ScenarioBlocked(
        "this vault already has a settings window open that this scenario did not open; it must stay untouched"
      );
    }
    if (existing) {
      await this.mutate(() => this.page.evaluate(CLOSE_SETTINGS_SOURCE), authority, { timeoutMs: this.evalTimeoutMs, label: "settings window close" });
      for (let i = 0; i < 16 && !existing.isClosed(); i++) await sleep(250);
      if (!existing.isClosed()) throw new Error("owned settings popout remained open before settings reopen");
    }
    // Obsidian routes palette entries and commands through its active-window
    // tracking, which does not reliably target a background test window, so the
    // documented settings API is the navigation setup here (see tests/README.md).
    this.assertActive(authority);
    await this.mutate(() => this.page.evaluate(OPEN_SETTINGS_SOURCE), authority, { timeoutMs: this.evalTimeoutMs, label: "settings window open" });
    for (let i = 0; i < 24; i++) {
      const popout = await this.findOwnedSettingsPopout({ allowMissing: true });
      if (popout && (await popout.locator(".vertical-tab-nav-item").first().isVisible({ timeout: 300 }).catch(() => false))) {
        this.assertActive(authority);
        this.settingsPage = popout;
        popout.setDefaultTimeout(MODAL_TIMEOUT);
        return popout;
      }
      await sleep(250);
    }
    throw new ScenarioBlocked("this vault's settings window did not open");
  }

  async closeSettings(authority = null) {
    this.assertActive(authority);
    // The popout's header close button is hover-gated; the documented API closes it.
    await this.mutate(() => this.page.evaluate(CLOSE_SETTINGS_SOURCE), authority, { timeoutMs: this.evalTimeoutMs, label: "settings window close" });
    const popout = this.settingsPage;
    if (!popout) return;
    for (let i = 0; i < 16 && !popout.isClosed(); i++) await sleep(250);
    if (!popout.isClosed()) throw new Error("owned settings popout remained open after close request");
    this.settingsPage = undefined;
  }

  async openPluginTab(settingsPage, authority = null) {
    this.assertActive(authority);
    // A nested settings subpage replaces the vertical nav; back out of it first.
    if (!(await settingsPage.locator(".vertical-tab-nav-item").first().isVisible({ timeout: 800 }).catch(() => false))) {
      const back = settingsPage.locator(".setting-page-back-button, .modal-setting-back-button").first();
      this.assertActive(authority);
      await this.mutate(() => back.click({ timeout: MODAL_TIMEOUT }), authority);
    }
    this.assertActive(authority);
    await this.mutate(() => settingsPage.locator(".vertical-tab-nav-item", { hasText: "Subscription Calculator" }).click(), authority);
    await this.namedSettingRow(settingsPage, "Custom currencies").waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
  }

  currencyRow(settingsPage, displayLabel) {
    return settingsPage
      .locator(".setting-item.mod-action")
      .filter({ has: settingsPage.locator(".setting-item-name", { hasText: displayLabel }) });
  }

  /** Setting rows matched by their exact name element, never by description text. */
  namedSettingRow(settingsPage, name) {
    return settingsPage
      .locator(".setting-item")
      .filter({ has: settingsPage.locator(".setting-item-name", { hasText: new RegExp(`^${name}$`) }) })
      .first();
  }

  async openCustomCurrenciesPage(settingsPage, authority = null) {
    await this.openPluginTab(settingsPage, authority);
    this.assertActive(authority);
    await this.mutate(() => this.namedSettingRow(settingsPage, "Custom currencies").click(), authority);
    await settingsPage.locator('[aria-label="Add currency"]').waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
  }

  /** Add a custom currency through the real settings UI (ungated fixture flavor). */
  async addCustomCurrency({ label, marker = "" }) {
    this.assertActive();
    const settingsPage = await this.openSettings();
    await this.openCustomCurrenciesPage(settingsPage);
    this.assertActive();
    await this.mutate(() => settingsPage.locator('[aria-label="Add currency"]').click());
    const modal = settingsPage.locator(".modal .subscription-calculator-modal");
    await modal.waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
    await this.expectInitialFocus(modal, "Currency label", "Add-currency dialog");
    await this.mutate(() => modal.locator('input[aria-label="Currency label"]').fill(label));
    if (marker) await this.mutate(() => modal.locator('input[aria-label="Symbol"]').fill(marker));
    const displayLabel = marker ? `${label} ${marker}` : label;
    // Intent registered before the save; id reconciled after the persisted write.
    const registered = { label, displayLabel, code: null };
    this.assertActive();
    this.createdCurrencies.push(registered);
    await this.mutate(() => modal
      .locator(".subscription-calculator-modal-actions")
      .getByRole("button", { name: "Add currency", exact: true })
      .click());
    await modal.waitFor({ state: "hidden", timeout: MODAL_TIMEOUT });
    const saved = await waitForVaultData(
      this.config,
      (data) => data.customCurrencies.some((currency) => currency.label === label),
      8000,
      `saved custom currency "${label}"`
    );
    this.assertActive();
    registered.code = saved.data.customCurrencies.find((currency) => currency.label === label)?.code ?? null;
    return registered;
  }

  /** Delete a custom currency by label through the settings UI and its confirmation. */
  async deleteCustomCurrency(label, displayLabel, authority = null) {
    this.assertActive(authority);
    // A registered intent may never have persisted (the scenario can be blocked
    // before its save); reconcile persisted absence before opening any window.
    const persisted = await readVaultData(this.config);
    if (!persisted.data.customCurrencies.some((currency) => currency.label === label)) {
      this.assertActive(authority);
      this.createdCurrencies = this.createdCurrencies.filter((item) => item.label !== label);
      return false;
    }
    const settingsPage = this.settingsPage ?? (await this.openSettings(authority));
    await this.openCustomCurrenciesPage(settingsPage, authority);
    const row = this.currencyRow(settingsPage, displayLabel ?? label);
    if (!(await row.first().isVisible().catch(() => false))) {
      throw new Error(`custom currency "${label}" exists in data but has no row on the settings page`);
    }
    this.assertActive(authority);
    await this.mutate(() => row.first().click(), authority);
    const modal = settingsPage.locator(".modal .subscription-calculator-modal");
    await modal.waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
    await this.mutate(() => modal
      .locator(".subscription-calculator-modal-actions")
      .getByRole("button", { name: /^Delete currency$|^Archive currency$/ })
      .click(), authority);
    const confirm = settingsPage.locator(".modal .subscription-calculator-discard-actions");
    await confirm.waitFor({ state: "visible", timeout: MODAL_TIMEOUT });
    await this.mutate(() => confirm.getByRole("button", { name: /^Delete currency$|^Archive currency$/ }).click(), authority);
    await modal.waitFor({ state: "hidden", timeout: MODAL_TIMEOUT });
    await waitForVaultData(
      this.config,
      (data) => !data.customCurrencies.some((currency) => currency.label === label),
      8000,
      `removal of custom currency "${label}"`
    );
    this.assertActive(authority);
    this.createdCurrencies = this.createdCurrencies.filter((item) => item.label !== label);
    return true;
  }

  /**
   * Flip a plugin-settings toggle by its exact row name and wait for the persisted
   * value. The current value comes from persisted data: Obsidian mirrors toggle
   * state on the container's is-enabled class and does not sync input.checked in
   * this build, so isChecked() misreads every toggle. The click goes through the
   * visible container (the real user surface), and the persisted value is always
   * verified afterwards, whether or not a click was needed.
   */
  async setToggleSetting(name, key, value, { record = true } = {}, authority = null) {
    this.assertActive(authority);
    const settingsPage = this.settingsPage ?? (await this.openSettings(authority));
    await this.openPluginTab(settingsPage, authority);
    const row = this.namedSettingRow(settingsPage, name);
    const current = (await readVaultData(this.config, `setToggleSetting:${key}:current`)).data.settings[key];
    if (current !== value) {
      // Intent registered before the attempted mutation so cleanup restores the
      // original even when the disk wait times out after a transient failure.
      this.assertActive(authority);
      if (record) this.settingChanges.push({ name, key, from: current, to: value });
      await this.mutate(() => row.locator(".checkbox-container").click(), authority);
      await waitForKnownSaveData(this.config, (data) => data.settings[key] === value, 8000, `${key}=${value}`, `setToggleSetting:${key}`);
    }
    const after = await readVaultData(this.config, `setToggleSetting:${key}:after`);
    this.assertActive(authority);
    if (after.data.settings[key] !== value) {
      throw new Error(`setting ${key} is ${after.data.settings[key]} after the toggle interaction, expected ${value}`);
    }
    return current;
  }

  /**
   * Undo everything this suite created or changed. Best-effort per item: problems
   * are collected, never thrown past the caller, and reported in the run summary.
   */
  async restore() {
    if (this.restoring) return { complete: false, problems: ["fixture restore is already in progress"] };
    this.restoring = true;
    const outstanding = [...this.activeMutations];
    if (outstanding.length) {
      try {
        await bounded(Promise.allSettled(outstanding), this.cleanupTimeoutMs, "scenario fixture mutation settlement");
      } catch (error) {
        return {
          complete: false,
          problems: [`scenario fixture mutation remains in flight; cleanup cannot be confirmed: ${error.message}`],
        };
      }
    }
    return await this.restoreFixtures();
  }

  async restoreFixtures() {
    const problems = [];
    for (const change of [...this.settingChanges].reverse()) {
      try {
        if (change.restoreVia === "view-toolbar") {
          const button = this.page.locator('.subscription-calculator-toolbar button[data-focus-key="show-disabled"]');
          const current = (await readVaultData(this.config, `cleanup-toolbar:${change.key}:current`)).data.settings[change.key];
          if (current !== change.from) {
            await this.ensureViewOpen(this.#cleanupAuthority);
            await this.mutate(() => button.click(), this.#cleanupAuthority);
            await waitForKnownSaveData(
              this.config,
              (data) => data.settings[change.key] === change.from,
              8000,
              `${change.key}=${change.from}`,
              `cleanup-toolbar:${change.key}`
            );
          }
        } else {
          await this.setToggleSetting(change.name, change.key, change.from, { record: false }, this.#cleanupAuthority);
        }
        this.settingChanges = this.settingChanges.filter((item) => item !== change);
      } catch (error) {
        problems.push(`setting ${change.name} back to ${change.from}: ${error.message}`);
      }
    }
    for (const currency of [...this.createdCurrencies]) {
      try {
        await this.deleteCustomCurrency(currency.label, currency.displayLabel, this.#cleanupAuthority);
      } catch (error) {
        problems.push(`delete custom currency ${currency.label}: ${error.message}`);
      }
    }
    for (const subscription of [...this.createdSubscriptions]) {
      try {
        await this.deleteSubscription(subscription.name, this.#cleanupAuthority);
      } catch (error) {
        problems.push(`delete subscription ${subscription.name}: ${error.message}`);
      }
    }
    if (!this.settingsPage && this.effects.snapshot().some((effect) => effect.label === "settings window open" && effect.timedOut)) {
      // A timed-out open cannot prove the page did not open. Adopt a discovered
      // popout only when the baseline recorded none, so the window is uniquely
      // attributable to this run's own open intent; otherwise preserve it.
      if (this.ownershipBaseline?.settingsPopout === false) {
        try {
          const discovered = await this.findOwnedSettingsPopout({ allowMissing: true });
          if (discovered) this.settingsPage = discovered;
        } catch (error) {
          problems.push(`settings window opened by the run could not be identified after its timed-out open: ${error.message}`);
        }
      } else if (this.ownershipBaseline?.settingsPopout === true) {
        problems.push("timed-out settings open cannot be reconciled against a pre-existing settings window; any settings window now open is left untouched");
      } else {
        problems.push("timed-out settings open could not be reconciled without a pre-scenario ownership baseline; any settings window now open is left untouched");
      }
    }
    if (this.settingsPage && !this.settingsPage.isClosed()) {
      try {
        await this.closeSettings(this.#cleanupAuthority);
      } catch (error) {
        problems.push(`close settings window: ${error.message}`);
      }
    }
    // If this run opened the subscriptions view, undo that layout change as well.
    if (this.viewWasOpen === false) {
      try {
        const state = await this.effects.run(() => this.page.evaluate(DETACH_VIEW_SOURCE), "subscriptions view close").catch(
          (error) => ({ ok: false, error: String(error) })
        );
        if (!state.ok) problems.push(`close subscriptions view opened by the run: ${state.error}`);
      } catch (error) {
        problems.push(`close subscriptions view opened by the run: ${error.message}`);
      }
    }
    return { complete: problems.length === 0, problems };
  }
}
