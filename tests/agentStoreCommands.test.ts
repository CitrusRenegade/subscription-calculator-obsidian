import { describe, expect, it, vi } from "vitest";
import type { Clock } from "../src/date/Clock";
import type { CurrencyMeta } from "../src/types";
import { primaryGate, storeTest } from "./helpers/storeFixture";
import { errorOf } from "./helpers/deferred";
import { buildData } from "./helpers/subscriptionFactory";
import { stubWindowTimers } from "./helpers/timers";

vi.mock("obsidian", async () => ({ ...(await import("./obsidianMock")), requestUrl: vi.fn() }));

const { pendingReleases, fixture } = storeTest();
const fixedClock: Clock = { now: () => new Date("2026-06-27T12:00:00Z") };

function token(overrides: Partial<CurrencyMeta> = {}): CurrencyMeta {
  return { code: "TOK", label: "TOKEN", amountMarker: "T", scale: 2, source: "custom", ...overrides };
}

function quietFixture(save: () => Promise<void> = vi.fn(async () => undefined), data = buildData()) {
  data.settings.faviconProvider = "none";
  const f = fixture(data, save, fixedClock);
  const notify = vi.fn();
  f.store.subscribe(notify);
  return { ...f, save, notify };
}

describe("deleteSubscriptionCommand", () => {
  it("removes the record, saves once and returns it as it was", async () => {
    const { data, store, save, notify } = quietFixture();

    const result = await store.deleteSubscriptionCommand("ab1");

    expect(result).toMatchObject({ id: "ab1", dryRun: false, changed: true, item: { name: "Old name" } });
    expect(data.subscriptions).toEqual([]);
    expect(save).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
  });

  it("previews a delete without saving, notifying or removing anything", async () => {
    const { data, store, save, notify } = quietFixture();

    const result = await store.deleteSubscriptionCommand("ab1", { dryRun: true });

    expect(result).toMatchObject({ id: "ab1", dryRun: true, item: { name: "Old name" } });
    expect(data.subscriptions).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([false, true])("reports a missing id as NOT_FOUND (dryRun %s)", async (dryRun) => {
    const { store, save, notify } = quietFixture();

    await expect(store.deleteSubscriptionCommand("missing", { dryRun }))
      .rejects.toMatchObject({ code: "NOT_FOUND", field: "id" });
    expect(save).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("rolls back a failed save as SAVE_FAILED and reinstates a pending disable", async () => {
    const { setTimeout } = stubWindowTimers();
    let fail = false;
    const { data, store } = quietFixture(vi.fn(async () => {
      if (fail) throw new Error("disk full");
    }));
    await store.setSubscriptionEnabled("ab1", false);
    fail = true;

    await expect(store.deleteSubscriptionCommand("ab1"))
      .rejects.toMatchObject({ code: "SAVE_FAILED", message: "Saving the subscription failed." });

    expect(data.subscriptions[0]?.id).toBe("ab1");
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    expect(setTimeout).toHaveBeenCalledTimes(2);
  });

  it.each(["gui", "agent"] as const)("keeps a pending disable and releases its marker when a %s delete throws midway", async (kind) => {
    stubWindowTimers();
    const { data, icons, store } = quietFixture();
    await store.setSubscriptionEnabled("ab1", false);
    const clear = vi.spyOn(icons, "clearIcon").mockImplementationOnce(() => { throw new Error("icon cache broken"); });

    const deleting = kind === "gui" ? store.deleteSubscription("ab1") : store.deleteSubscriptionCommand("ab1");
    await expect(deleting).rejects.toBeDefined();

    expect(data.subscriptions[0]?.id).toBe("ab1");
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    clear.mockRestore();
    await store.deleteSubscriptionCommand("ab1");
    expect(data.subscriptions).toEqual([]);
  });

  it("deletes a record whose disable is still undoable and drops its intent", async () => {
    const { clearTimeout } = stubWindowTimers();
    const { data, store } = quietFixture();
    await store.setSubscriptionEnabled("ab1", false);

    const result = await store.deleteSubscriptionCommand("ab1");

    expect(result.effectiveStatus).toBe("disabled");
    expect(data.subscriptions).toEqual([]);
    expect(clearTimeout).toHaveBeenCalled();
  });

  it("prunes an archived custom currency only used by the deleted record", async () => {
    const data = buildData({ currencyCode: "TOK" });
    data.customCurrencies.push(token({ isArchived: true }));
    const { store } = quietFixture(undefined, data);

    await store.deleteSubscriptionCommand("ab1");

    expect(data.customCurrencies).toEqual([]);
  });

  it("observes a queued GUI delete before deciding NOT_FOUND", async () => {
    const gate = primaryGate(pendingReleases);
    const { store } = quietFixture(gate.save);

    const gui = store.deleteSubscription("ab1");
    await gate.started;
    const agent = store.deleteSubscriptionCommand("ab1");
    gate.open();

    await gui;
    await expect(agent).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("GUI edits of a record deleted meanwhile", () => {
  it("fail for a dialog that requires the record and stay silent for card editors", async () => {
    const { store } = quietFixture();
    await store.deleteSubscriptionCommand("ab1");

    await expect(store.updateSubscription("ab1", { name: "Late" }, { requireExisting: true }))
      .rejects.toThrow("This subscription no longer exists.");
    await expect(store.updateSubscription("ab1", { name: "Late" })).resolves.toBeUndefined();
  });
});

describe("setSubscription previous snapshot", () => {
  it("returns a detached record from before the edit, also for previews", async () => {
    const { store } = quietFixture();

    const preview = await store.setSubscription("ab1", { name: "Preview" }, { dryRun: true });
    const result = await store.setSubscription("ab1", { name: "New name" });

    expect(preview.previous?.item.name).toBe("Old name");
    expect(result.previous?.item.name).toBe("Old name");
    expect(result.item.name).toBe("New name");
  });
});

describe("custom currency commands", () => {
  it("creates a currency and returns its allocated code", async () => {
    const { data, store, save } = quietFixture();

    const result = await store.createCustomCurrencyCommand({ label: "bonus", amountMarker: "✨", scale: 0 });

    expect(result.code).toMatch(/^CUSTOM_[0-9A-F]{8}$/);
    expect(result).toMatchObject({ changed: true, dryRun: false, currency: { label: "BONUS", scale: 0 } });
    expect(data.customCurrencies.map((currency) => currency.code)).toEqual([result.code]);
    expect(save).toHaveBeenCalledOnce();
  });

  it("previews a creation without allocating a code or saving", async () => {
    const { data, store, save, notify } = quietFixture();

    const result = await store.createCustomCurrencyCommand({ label: "bonus", scale: 2 }, { dryRun: true });

    expect(result).toMatchObject({ code: null, dryRun: true, currency: { label: "BONUS" } });
    expect(data.customCurrencies).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    [{ label: "", scale: 2 }, "label"],
    [{ label: "TOOLONGLABEL", scale: 2 }, "label"],
    [{ label: "OK", amountMarker: "seven!!", scale: 2 }, "amountMarker"],
    [{ label: "OK", scale: 3 }, "scale"],
  ])("rejects invalid details %j with the dialog message and a field", async (input, field) => {
    const { store, save } = quietFixture();

    await expect(store.createCustomCurrencyCommand(input)).rejects.toMatchObject({
      code: "VALIDATION_FAILED", field, message: "Enter valid custom currency details.",
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects a label that duplicates a selectable currency", async () => {
    const data = buildData();
    data.customCurrencies.push(token());
    const { store } = quietFixture(undefined, data);

    await expect(store.createCustomCurrencyCommand({ label: "token", amountMarker: "T", scale: 2 }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED", field: "label" });
  });

  it("updates provided fields and reports the previous currency", async () => {
    const data = buildData();
    data.customCurrencies.push(token());
    const { store, save } = quietFixture(undefined, data);

    const result = await store.updateCustomCurrencyCommand("tok", { label: "Points", amountMarker: null });

    expect(result).toMatchObject({
      code: "TOK", changed: true,
      currency: { label: "POINTS", amountMarker: undefined, scale: 2 },
      previous: { label: "TOKEN", amountMarker: "T" },
    });
    expect(save).toHaveBeenCalledOnce();
  });

  it("treats an identical update as a no-op without saving or notifying", async () => {
    const data = buildData();
    data.customCurrencies.push(token());
    const { store, save, notify } = quietFixture(undefined, data);

    const result = await store.updateCustomCurrencyCommand("TOK", { label: "token", amountMarker: "T" });

    expect(result.changed).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps the scale of a used currency", async () => {
    const data = buildData({ currencyCode: "TOK" });
    data.customCurrencies.push(token());
    const { store } = quietFixture(undefined, data);

    await expect(store.updateCustomCurrencyCommand("TOK", { scale: 0 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED", field: "scale",
      message: "Price format cannot be changed while this currency is used.",
    });
  });

  it.each([
    ["USD", "INVALID_ARGUMENT"],
    ["NOPE", "NOT_FOUND"],
  ])("rejects changing %s with %s", async (code, expected) => {
    const { store } = quietFixture();

    expect(await errorOf(store.updateCustomCurrencyCommand(code, { label: "X" })))
      .toMatchObject({ code: expected, field: "code" });
    expect(await errorOf(store.deleteCustomCurrencyCommand(code)))
      .toMatchObject({ code: expected, field: "code" });
  });

  it("deletes an unused currency and falls back from it as the default", async () => {
    const data = buildData();
    data.customCurrencies.push(token());
    data.settings.defaultCurrency = "TOK";
    const { store } = quietFixture(undefined, data);

    const preview = await store.deleteCustomCurrencyCommand("TOK", { dryRun: true });
    expect(data.customCurrencies).toHaveLength(1);
    const result = await store.deleteCustomCurrencyCommand("TOK");

    expect(preview).toMatchObject({ outcome: "deleted", dryRun: true, defaultCurrency: "USD" });
    expect(result).toMatchObject({ outcome: "deleted", dryRun: false, defaultCurrency: "USD" });
    expect(data.customCurrencies).toEqual([]);
    expect(data.settings.defaultCurrency).toBe("USD");
  });

  it("archives a used currency instead of deleting it", async () => {
    const data = buildData({ currencyCode: "TOK" });
    data.customCurrencies.push(token());
    const { store } = quietFixture(undefined, data);

    const result = await store.deleteCustomCurrencyCommand("TOK");

    expect(result.outcome).toBe("archived");
    expect(data.customCurrencies[0]?.isArchived).toBe(true);
    expect(data.subscriptions[0]?.price.currencyCode).toBe("TOK");
  });

  it("rolls back a failed currency save as SAVE_FAILED", async () => {
    const data = buildData();
    data.customCurrencies.push(token());
    const { store } = quietFixture(vi.fn(async () => { throw new Error("disk full"); }), data);

    await expect(store.updateCustomCurrencyCommand("TOK", { label: "NEW" }))
      .rejects.toMatchObject({ code: "SAVE_FAILED", message: "Saving the currency failed." });
    expect(data.customCurrencies[0]?.label).toBe("TOKEN");
  });

  it("keeps GUI wrappers on the same validation messages", async () => {
    const data = buildData({ currencyCode: "TOK" });
    data.customCurrencies.push(token());
    const { store } = quietFixture(undefined, data);

    await expect(store.addCustomCurrency({ label: "", scale: 2 }))
      .rejects.toThrow("Enter valid custom currency details.");
    await expect(store.updateCustomCurrency("TOK", { scale: 0 }))
      .rejects.toThrow("Price format cannot be changed while this currency is used.");
    await store.deleteCustomCurrency("TOK");
    expect(data.customCurrencies[0]?.isArchived).toBe(true);
  });
});

describe("exportBackupJson", () => {
  it("exports settled data as a restorable backup", async () => {
    const { store } = quietFixture();

    const backup = JSON.parse(await store.exportBackupJson()) as { payload: { subscriptions: Array<{ id: string }> } };

    expect(backup.payload.subscriptions.map((item) => item.id)).toEqual(["ab1"]);
  });
});
