import { describe, expect, it, vi } from "vitest";
import { createBackup } from "../src/data/backup";
import { MAX_CUSTOM_BILLING_PERIOD_DAYS } from "../src/constants";
import { SubscriptionStore } from "../src/data/SubscriptionStore";
import { createDefaultData } from "../src/data/defaultData";
import { StoredDataCompatibilityError } from "../src/data/dataCompatibility";
import { IconService } from "../src/icons/IconService";
import { DataBackedCurrencyRegistry } from "../src/money/CurrencyRegistry";
import type { Clock } from "../src/date/Clock";
import type { PluginData } from "../src/types";
import { buildData } from "./helpers/subscriptionFactory";
import { ownStoreJob, saveGate, storeTest } from "./helpers/storeFixture";
import { stubWindowTimers, useRecordedTimers } from "./helpers/timers";

const { pendingReleases, jobs, fixture } = storeTest();

function createStore(
  data: PluginData,
  saveData: () => Promise<void> = async () => undefined,
  clock: Clock = { now: () => new Date("2026-06-27T12:00:00Z") }
): SubscriptionStore {
  return fixture(data, saveData, clock).store;
}

describe("subscription store", () => {
  it("keeps a newer card toggle authoritative over a queued form status save", async () => {
    stubWindowTimers();
    const saves = saveGate(pendingReleases, 2);
    const data = createDefaultData();
    const store = createStore(data, saves.save);
    await store.addSubscription({ name: "Before", priceText: "12", currencyCode: "USD", billingPeriod: "monthly" });
    const id = data.subscriptions[0].id;
    const blocker = ownStoreJob(jobs, store.updateSubscription(id, { name: "Blocking" }));
    await saves.started;
    const formSave = ownStoreJob(jobs, store.updateSubscription(id, { name: "After", status: "enabled" }));
    await store.setSubscriptionEnabled(id, false);
    saves.open(); await blocker; await formSave;
    expect(data.subscriptions[0].name).toBe("After");
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    await store.flushDisableGracePeriods();
    expect(data.subscriptions[0].status).toBe("disabled");
  });
  it("saves edited details and status atomically and rolls both back on failure", async () => {
    const data = createDefaultData();
    const save = vi.fn(async () => undefined);
    const store = createStore(data, save);
    await store.addSubscription({ name: "Before", priceText: "12", currencyCode: "USD", billingPeriod: "monthly" });
    const id = data.subscriptions[0].id;
    save.mockRejectedValueOnce(new Error("disk full"));
    await expect(store.updateSubscription(id, { name: "After", status: "disabled" })).rejects.toThrow("disk full");
    expect(data.subscriptions[0]).toMatchObject({ name: "Before", status: "enabled" });
    save.mockClear();
    await store.updateSubscription(id, { name: "After", status: "disabled" });
    expect(data.subscriptions[0]).toMatchObject({ name: "After", status: "disabled" });
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    expect(save).toHaveBeenCalledOnce();
  });
  it("restores a consumed disable intent when an atomic form save fails", async () => {
    stubWindowTimers();
    const data = createDefaultData();
    const save = vi.fn(async () => undefined);
    const store = createStore(data, save);
    await store.addSubscription({ name: "Before", priceText: "12", currencyCode: "USD", billingPeriod: "monthly" });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);
    save.mockRejectedValueOnce(new Error("disk full"));
    await expect(store.updateSubscription(id, { name: "After", status: "enabled" })).rejects.toThrow("disk full");
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    expect(data.subscriptions[0]).toMatchObject({ name: "Before", status: "enabled" });
    await store.flushDisableGracePeriods();
    expect(data.subscriptions[0].status).toBe("disabled");
  });
  it("can create disabled subscriptions that are excluded from totals", async () => {
    const data = createDefaultData();
    const store = createStore(data);

    await store.addSubscription({
      name: "Paused service",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
      status: "disabled",
    });

    expect(data.subscriptions[0]).toMatchObject({
      name: "Paused service",
      status: "disabled",
    });
    expect(data.subscriptions[0]?.disabledOn).toBeUndefined();
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    expect(store.getTotalsByCurrency()).toEqual([]);
  });

  it("rejects an invalid custom period update without discarding its saved days", async () => {
    const data = createDefaultData();
    const store = createStore(data);
    await store.addSubscription({
      name: "Custom service",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "custom",
      customBillingPeriodDays: 30,
    });

    await expect(
      store.updateSubscription(data.subscriptions[0]?.id ?? "", {
        customBillingPeriodDays: 0,
      })
    ).rejects.toThrow(
      `Custom billing period must be between 1 and ${MAX_CUSTOM_BILLING_PERIOD_DAYS} days.`
    );

    await expect(
      store.updateSubscription(data.subscriptions[0]?.id ?? "", {
        customBillingPeriodDays: MAX_CUSTOM_BILLING_PERIOD_DAYS + 1,
      })
    ).rejects.toThrow(
      `Custom billing period must be between 1 and ${MAX_CUSTOM_BILLING_PERIOD_DAYS} days.`
    );

    expect(data.subscriptions[0]?.customBillingPeriodDays).toBe(30);
  });

  it("rolls a subscription back when its updated data cannot be saved", async () => {
    const data = createDefaultData();
    let saveFails = false;
    const store = createStore(data, async () => {
      if (saveFails) throw new Error("disk full");
    });
    await store.addSubscription({
      name: "Reliable service",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });

    saveFails = true;
    await expect(
      store.updateSubscription(data.subscriptions[0]?.id ?? "", { priceText: "30" })
    ).rejects.toThrow("disk full");

    expect(data.subscriptions[0]?.price.amountMinor).toBe(2000);
  });

  it("does not roll back a later update when an earlier save fails", async () => {
    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Reliable service",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0]?.id ?? "";

    const firstUpdate = ownStoreJob(jobs, store.updateSubscription(id, { priceText: "30" }));
    const secondUpdate = ownStoreJob(jobs, store.updateSubscription(id, { name: "Renamed service" }));
    await saves.started;
    saves.fail(new Error("disk full"));

    await expect(firstUpdate).rejects.toThrow("disk full");
    await secondUpdate;

    expect(data.subscriptions[0]).toMatchObject({
      name: "Renamed service",
      price: { amountMinor: 2000, currencyCode: "USD" },
    });
  });

  it("keeps restored data when a prior queued save fails", async () => {
    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Current service",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const updated = ownStoreJob(jobs, store.updateSubscription(data.subscriptions[0]?.id ?? "", {
      priceText: "30",
    }));
    await saves.started;

    const replacement = createDefaultData();
    replacement.settings.defaultCurrency = "EUR";
    const restored = ownStoreJob(jobs, store.restoreBackupJson(
      JSON.stringify(createBackup(replacement)),
      () => true
    ));
    saves.fail(new Error("disk full"));

    await expect(updated).rejects.toThrow("disk full");
    await restored;
    expect(data.settings.defaultCurrency).toBe("EUR");
    expect(data.subscriptions).toEqual([]);
  });

  it("keeps committed data when a listener throws", async () => {
    const data = createDefaultData();
    const store = createStore(data);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    store.subscribe(() => {
      throw new Error("render failed");
    });

    await store.addSubscription({
      name: "Reliable service",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });

    expect(data.subscriptions[0]?.name).toBe("Reliable service");
    expect(error).toHaveBeenCalledWith(
      "Subscription view listener failed:",
      expect.any(Error)
    );
  });

  it("rolls settings back when they cannot be saved", async () => {
    const data = createDefaultData();
    const store = createStore(data, async () => {
      throw new Error("disk full");
    });

    await expect(
      store.updateSettings((settings) => {
        settings.showDisabled = true;
      })
    ).rejects.toThrow("disk full");

    expect(data.settings.showDisabled).toBe(false);
  });

  it("does not retain a new subscription when its first save fails", async () => {
    const data = createDefaultData();
    const store = createStore(data, async () => {
      throw new Error("disk full");
    });

    await expect(
      store.addSubscription({
        name: "Unsaved service",
        priceText: "20",
        currencyCode: "USD",
        billingPeriod: "monthly",
      })
    ).rejects.toThrow("disk full");

    expect(data.subscriptions).toEqual([]);
  });

  it.each([
    ["keeps a pending disable when flushing", (store: SubscriptionStore, id: string) => store.flushDisableGracePeriods()],
    ["restores a pending disable when deleting", (store: SubscriptionStore, id: string) => store.deleteSubscription(id)],
  ])("%s it cannot be saved", async (_title, failTo) => {
    const { setTimeout } = stubWindowTimers();

    const data = createDefaultData();
    let saveFails = false;
    const store = createStore(data, async () => {
      if (saveFails) throw new Error("disk full");
    });
    await store.addSubscription({
      name: "Pending disable",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);
    saveFails = true;

    await expect(failTo(store, id)).rejects.toThrow("disk full");

    expect(data.subscriptions[0]?.status).toBe("enabled");
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
    expect(setTimeout).toHaveBeenCalledTimes(2);
  });

  it("notifies views after restoring a pending disable from a failed delete", async () => {
    stubWindowTimers();

    const data = createDefaultData();
    let saveFails = false;
    const store = createStore(data, async () => {
      if (saveFails) throw new Error("disk full");
    });
    await store.addSubscription({
      name: "Visible pending delete",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);

    const enabledCounts: number[] = [];
    store.subscribe(() => enabledCounts.push(store.getEnabledSubscriptions().length));
    saveFails = true;

    await expect(store.deleteSubscription(id)).rejects.toThrow("disk full");

    expect(enabledCounts).toEqual([0]);
  });

  it("keeps a later enable when the grace timer fires behind a busy write queue", async () => {
    const { timerCallbacks } = stubWindowTimers(true);

    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Queued enable",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    const busyUpdate = ownStoreJob(jobs, store.updateSubscription(id, { name: "Still queued" }));
    await saves.started;

    await store.setSubscriptionEnabled(id, false);
    const enabling = ownStoreJob(jobs, store.setSubscriptionEnabled(id, true));
    timerCallbacks[0]?.();
    saves.open();

    await busyUpdate;
    await enabling;

    expect(data.subscriptions[0]?.status).toBe("enabled");
    expect(store.getEnabledSubscriptions()).toHaveLength(1);
  });

  it("keeps the persisted enabled state when both a grace flush and queued enable fail", async () => {
    stubWindowTimers();

    const data = createDefaultData();
    let saveCount = 0;
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, async () => {
      saveCount += 1;
      if (saveCount === 3) throw new Error("enable save failed");
      await saves.save();
    });
    await store.addSubscription({
      name: "Double save failure",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);

    const flushing = ownStoreJob(jobs, store.flushDisableGracePeriods());
    await saves.started;
    const enabling = ownStoreJob(jobs, store.setSubscriptionEnabled(id, true));
    saves.fail(new Error("flush save failed"));

    await expect(flushing).rejects.toThrow("flush save failed");
    await expect(enabling).resolves.toBeUndefined();
    expect(data.subscriptions[0]?.status).toBe("enabled");
    expect(store.getEnabledSubscriptions()).toHaveLength(1);
  });

  it("keeps a later disable when an earlier enable is waiting behind a write", async () => {
    stubWindowTimers();

    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Queued disable",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
      status: "disabled",
    });
    const id = data.subscriptions[0].id;
    const busyUpdate = ownStoreJob(jobs, store.updateSubscription(id, { name: "Still queued" }));
    await saves.started;

    const enabling = ownStoreJob(jobs, store.setSubscriptionEnabled(id, true));
    await store.setSubscriptionEnabled(id, false);
    saves.open();

    await busyUpdate;
    await enabling;
    expect(data.subscriptions[0]?.status).toBe("disabled");
    expect(store.getEnabledSubscriptions()).toHaveLength(0);
  });

  it("does not retry a delayed disable after the store is disposed", async () => {
    const { setTimeout } = stubWindowTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Dispose without retry",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    await store.setSubscriptionEnabled(data.subscriptions[0].id, false);

    store.dispose();
    await saves.started;
    saves.fail(new Error("disk full"));
    await store.readSnapshot();

    expect(setTimeout).toHaveBeenCalledTimes(1);
  });

  it("does not restore a delete grace period after disposal when saving fails", async () => {
    const { setTimeout } = stubWindowTimers();

    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Disposed delete",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);

    const deleting = ownStoreJob(jobs, store.deleteSubscription(id));
    await saves.started;
    store.dispose();
    saves.fail(new Error("disk full"));

    await expect(deleting).rejects.toThrow("disk full");
    expect(setTimeout).toHaveBeenCalledTimes(1);
  });

  it("saves a disable queued by its timer before disposal", async () => {
    const { timerCallbacks } = stubWindowTimers(true);

    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Queued before disposal",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    const busyUpdate = ownStoreJob(jobs, store.updateSubscription(id, { name: "Still queued" }));
    await saves.started;
    await store.setSubscriptionEnabled(id, false);
    timerCallbacks[0]?.();
    store.dispose();
    saves.open();

    await busyUpdate;
    await store.readSnapshot();

    expect(data.subscriptions[0]?.status).toBe("disabled");
    expect(saves.calls).toBe(3);
  });

  it("flushes a pending disable even when the store is disposed immediately", async () => {
    stubWindowTimers();

    const data = createDefaultData();
    const store = createStore(data);
    await store.addSubscription({
      name: "Pending disable",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });

    await store.setSubscriptionEnabled(data.subscriptions[0].id, false);
    const flushing = ownStoreJob(jobs, store.flushDisableGracePeriods());
    store.dispose();
    await flushing;

    expect(data.subscriptions[0]?.status).toBe("disabled");
  });

  it("does not restore a pending disable after a newer enable during a failed flush", async () => {
    const { setTimeout } = stubWindowTimers();

    const data = createDefaultData();
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, saves.save);
    await store.addSubscription({
      name: "Concurrent enable",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);

    const flushing = ownStoreJob(jobs, store.flushDisableGracePeriods());
    await saves.started;
    const enabling = ownStoreJob(jobs, store.setSubscriptionEnabled(id, true));
    saves.fail(new Error("disk full"));

    await expect(flushing).rejects.toThrow("disk full");
    await enabling;
    expect(data.subscriptions[0]?.status).toBe("enabled");
    expect(store.getEnabledSubscriptions()).toHaveLength(1);
    expect(setTimeout).toHaveBeenCalledTimes(1);
  });

  it("rolls a queued enable back when it cannot be saved after a flush", async () => {
    stubWindowTimers();

    const data = createDefaultData();
    let saveCount = 0;
    const saves = saveGate(pendingReleases, 2);
    const store = createStore(data, async () => {
      saveCount += 1;
      if (saveCount === 3) throw new Error("enable save failed");
      await saves.save();
    });
    await store.addSubscription({
      name: "Pending disable",
      priceText: "20",
      currencyCode: "USD",
      billingPeriod: "monthly",
    });
    const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);

    const flushing = ownStoreJob(jobs, store.flushDisableGracePeriods());
    await saves.started;
    const enabling = ownStoreJob(jobs, store.setSubscriptionEnabled(id, true));
    saves.open();

    await flushing;
    await expect(enabling).rejects.toThrow("enable save failed");
    expect(data.subscriptions[0]?.status).toBe("disabled");
  });
});

/**
 * The blocked store is one-way, so these stores are managed by the tests
 * themselves instead of the shared teardown (which drains via readSnapshot).
 */
describe("persisted-data compatibility barrier", () => {
  const compatError = new StoredDataCompatibilityError(
    "DATA_SCHEMA_UNSUPPORTED",
    "Subscription data uses a newer schema.",
    6
  );

  function createUnmanagedStore(
    data: PluginData,
    saveData: () => Promise<void> = async () => undefined,
    icons?: IconService
  ): SubscriptionStore {
    const registry = new DataBackedCurrencyRegistry(
      () => data.settings.defaultCurrency,
      () => data.customCurrencies
    );
    return new SubscriptionStore(
      data,
      registry,
      icons ?? new IconService(data, () => data.settings.faviconProvider),
      saveData
    );
  }

  it("rejects queued writes, queries, previews and blocked restores without saving", async () => {
    stubWindowTimers();
    const saves = vi.fn(async () => undefined);
    const store = createUnmanagedStore(buildData(), saves);
    const confirmRestore = vi.fn(() => true);
    store.blockForIncompatibleData(compatError);

    await expect(store.updateSettings(() => undefined)).rejects.toBe(compatError);
    await expect(store.readSnapshot()).rejects.toBe(compatError);
    await expect(
      store.setSubscription("ab1", { name: "X" }, { dryRun: true })
    ).rejects.toBe(compatError);
    await expect(store.restoreBackupJson("{}", confirmRestore)).rejects.toBe(compatError);
    expect(confirmRestore).not.toHaveBeenCalled();
    expect(saves).not.toHaveBeenCalled();
    expect(store.getBlockedCompatibilityError()).toBe(compatError);
  });

  it("rejects an operation queued before the block and never reaches the save", async () => {
    const gate = saveGate([], 1);
    const saves = vi.fn(gate.save);
    const store = createUnmanagedStore(buildData(), saves);
    // An operation that already entered its slot may finish its entered save.
    const running = ownStoreJob(jobs, store.updateSubscription("ab1", { name: "Running" }));
    await gate.started;
    store.blockForIncompatibleData(compatError);
    const queued = ownStoreJob(jobs, store.updateSubscription("ab1", { name: "Queued" }));

    gate.open();
    await running;
    await expect(queued).rejects.toBe(compatError);
    expect(saves).toHaveBeenCalledTimes(1);
    expect(store.getBlockedCompatibilityError()).toBe(compatError);
  });

  it("cancels pending disable intents without saving, and dispose flushes nothing", async () => {
    const { fire } = useRecordedTimers();
    const saves = vi.fn(async () => undefined);
    const store = createUnmanagedStore(buildData(), saves);
    const notified = vi.fn();
    store.subscribe(notified);
    // A pending disable persists nothing until its expiry, by design.
    await store.setSubscriptionEnabled("ab1", false);
    expect(saves).not.toHaveBeenCalled();

    store.blockForIncompatibleData(compatError);
    expect(notified).toHaveBeenCalled();

    // A timer expiring after the block is a silent no-op: no retry, no save.
    for (const callback of fire) callback();
    expect(saves).not.toHaveBeenCalled();

    store.dispose();
    expect(saves).not.toHaveBeenCalled();
  });

  it("refuses a GUI disable at the intent entry once blocked", async () => {
    const { setTimeout } = stubWindowTimers(true);
    const saves = vi.fn(async () => undefined);
    const store = createUnmanagedStore(buildData(), saves);
    store.blockForIncompatibleData(compatError);

    await expect(store.setSubscriptionEnabled("ab1", false)).resolves.toBeUndefined();
    expect(setTimeout).not.toHaveBeenCalled();
    expect(saves).not.toHaveBeenCalled();
  });

  it("stops a bulk icon refresh with the typed error when an in-flight commit hits the fence", async () => {
    stubWindowTimers();
    const compatError = new StoredDataCompatibilityError(
      "DATA_SCHEMA_UNSUPPORTED",
      "Subscription data uses a newer schema.",
      6
    );
    const saves = vi.fn(async () => {
      throw compatError;
    });
    const data = createDefaultData();
    for (const id of ["auto1", "auto2"]) {
      data.subscriptions.push({
        id,
        name: id,
        status: "enabled",
        price: { amountMinor: 100, currencyCode: "USD" },
        startDate: undefined,
        billingPeriod: "monthly",
        customBillingPeriodDays: undefined,
        serviceUrl: "https://" + id + ".example.com",
        icon: { mode: "auto", emoji: undefined, cacheKey: undefined },
        createdOn: "2026-10-23",
        updatedOn: "2026-10-23",
        disabledOn: undefined,
      });
    }
    const cachedIcon = {
      cacheKey: "k",
      sourceUrl: "https://x.example.com/favicon.png",
      serviceDomain: "x.example.com",
      dataUrl: "data:image/png;base64,icon",
      contentType: "image/png",
      fetchedOn: "2026-10-23",
    };
    const icons = {
      getCachedIcon: () => null,
      getReusableIcon: () => null,
      fetchAutoIcon: async () => cachedIcon,
      attachIcon: () => undefined,
      clearIcon: () => undefined,
    } as unknown as IconService;
    const store = createUnmanagedStore(data, saves, icons);

    // The first in-flight commit hits the fence; the batch must stop with the
    // typed error instead of reporting the block as ordinary failed icons.
    await expect(store.refreshAllIcons()).rejects.toBe(compatError);
    expect(saves).toHaveBeenCalledTimes(1);
  });
});
