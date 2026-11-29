import { Notice } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { AgentError, createAgentOperations, toAgentErrorDetail, type AgentErrorDetail } from "../src/agent/operations";
import { parseBackup } from "../src/data/backup";
import { StoreCommandError } from "../src/data/subscriptionCommands";
import type { Clock } from "../src/date/Clock";
import { manualGate, ownStoreJob, saveGate, storeTest } from "./helpers/storeFixture";
import { useRecordedTimers } from "./helpers/timers";

const { pendingReleases, jobs, fixture } = storeTest();
const fixedClock: Clock = { now: () => new Date("2026-06-27T12:00:00Z") };

function setup(save?: () => Promise<void>, clock: Clock = fixedClock) {
  const saveMock = vi.fn(save ?? (async () => undefined));
  const f = fixture(undefined, saveMock, clock);
  f.data.settings.faviconProvider = "none";
  const ops = createAgentOperations(f.store, f.registry, clock);
  const add = (name: string, status: "enabled" | "disabled" = "enabled") => f.store.addSubscription({
    name, status, priceText: "12.34", currencyCode: "USD", billingPeriod: "monthly", icon: { mode: "none" },
  });
  return { ...f, ops, add, save: saveMock };
}

/** The public error an agent would see for a rejected operation. */
async function failure(promise: Promise<unknown>): Promise<AgentErrorDetail> {
  try {
    await promise;
  } catch (error) {
    return toAgentErrorDetail(error, "test");
  }
  throw new Error("Expected the operation to fail");
}

async function expectStillPending(promise: Promise<unknown>): Promise<void> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
}

describe("agent reads", () => {
  it("lists every subscription sorted by name, ignoring the GUI showDisabled filter", async () => {
    const { data, ops, add } = setup();
    await add("YouTube", "disabled"); await add("netflix");
    data.settings.showDisabled = false;

    const all = await ops.listSubscriptions();
    const disabled = await ops.listSubscriptions({ status: "disabled", currency: "usd" });

    expect(all.subscriptions.map((item) => item.name)).toEqual(["netflix", "YouTube"]);
    expect(all.count).toBe(2);
    expect(disabled.subscriptions.map((item) => item.name)).toEqual(["YouTube"]);
  });

  it("rejects an unknown currency filter", async () => {
    const { ops } = setup();

    expect(await failure(ops.listSubscriptions({ currency: "invalid" })))
      .toMatchObject({ code: "INVALID_ARGUMENT", field: "currency" });
  });

  it("gets by exact id or case-insensitive name and reports ambiguity with candidates", async () => {
    const { data, ops, add } = setup();
    await add("Same"); await add("same"); await add("Netflix family");
    data.subscriptions[0].id = "a"; data.subscriptions[1].id = "b";

    expect((await ops.getSubscription({ name: "NETFLIX FAMILY" })).subscription.name).toBe("Netflix family");
    expect((await ops.getSubscription({ id: "a" })).subscription.id).toBe("a");
    expect(await failure(ops.getSubscription({ name: "same" }))).toEqual({
      code: "AMBIGUOUS_NAME", message: "Several subscriptions have this name. Specify id.", field: "name",
      matches: [{ id: "a", name: "Same" }, { id: "b", name: "same" }],
    });
    expect(await failure(ops.getSubscription({ id: "missing" }))).toMatchObject({ code: "NOT_FOUND", field: "id" });
    expect(await failure(ops.getSubscription({}))).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await failure(ops.getSubscription({ id: "a", name: "Same" }))).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("exposes exactly the public DTO fields, exact money and the next payment", async () => {
    const { data, ops, store } = setup();
    await store.addSubscription({ name: "Japanese", priceText: "1234", currencyCode: "JPY", billingPeriod: "custom",
      customBillingPeriodDays: 10, startDate: "2026-06-20", serviceUrl: "https://example.com", icon: { mode: "none" } });
    data.subscriptions[0].icon = { mode: "auto", cacheKey: "private-cache" };

    const { subscription } = await ops.getSubscription({ name: "Japanese" });

    expect(Object.keys(subscription).sort()).toEqual([
      "createdOn", "days", "disabledOn", "effectiveStatus", "id", "inDisableGracePeriod", "name",
      "nextPaymentDate", "period", "price", "startDate", "status", "updatedOn", "url",
    ]);
    expect(subscription).toMatchObject({
      price: { decimal: "1234", amountMinor: 1234, currencyCode: "JPY", scale: 0 },
      period: "custom", days: 10, startDate: "2026-06-20", nextPaymentDate: "2026-06-30",
      url: "https://example.com/",
    });
    expect(JSON.stringify(subscription)).not.toContain("private-cache");
  });

  it("prints large minor-unit amounts exactly", async () => {
    const { data, ops, add } = setup();
    await add("Service");
    data.subscriptions[0].price.amountMinor = 9007199254740990;

    expect((await ops.getSubscription({ name: "Service" })).subscription.price.decimal).toBe("90071992547409.90");
  });

  it("keeps a pending disable distinct from the saved status without consuming undo", async () => {
    useRecordedTimers();
    const { data, ops, store, add, save } = setup();
    await add("Grace"); const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);
    const saves = save.mock.calls.length;

    const { subscription } = await ops.getSubscription({ id });

    expect(subscription).toMatchObject({
      status: "enabled", effectiveStatus: "disabled", inDisableGracePeriod: true, nextPaymentDate: null,
    });
    expect(parseBackup(await store.exportBackupJson()).data.subscriptions[0].status).toBe("enabled");
    expect(save).toHaveBeenCalledTimes(saves);
  });

  it("keeps an expired disable effective while its save waits in the queue", async () => {
    useRecordedTimers();
    const gate = manualGate(pendingReleases);
    const { data, ops, store, add } = setup(gate.save);
    await add("Pending"); const id = data.subscriptions[0].id;
    await store.setSubscriptionEnabled(id, false);
    gate.arm();
    const saving = ownStoreJob(jobs, store.updateSettings((settings) => { settings.showDisabled = false; }));
    await gate.started;
    const reading = ownStoreJob(jobs, ops.getSubscription({ id }));
    await vi.advanceTimersByTimeAsync(1500);
    gate.open(); await saving;

    expect((await reading).subscription.effectiveStatus).toBe("disabled");
    expect((await ops.getSubscription({ id })).subscription).toMatchObject({ status: "disabled", inDisableGracePeriod: false });
  });

  it.each([
    ["edit", false], ["edit", true], ["delete", false], ["delete", true],
  ] as const)("reads settled %s state after save failure=%s", async (kind, fails) => {
    const gate = manualGate(pendingReleases);
    const { data, ops, store, add } = setup(gate.save);
    await add("Original"); const id = data.subscriptions[0].id;
    gate.arm();
    const mutation = kind === "edit" ? store.updateSubscription(id, { name: "Edited" }) : store.deleteSubscription(id);
    const outcome = mutation.catch((error: unknown) => error);
    jobs.push(outcome);
    await gate.started;
    const listing = ownStoreJob(jobs, ops.listSubscriptions());
    if (fails) gate.fail(new Error("disk full"));
    else gate.open();
    await outcome;

    const expected = fails ? ["Original"] : kind === "edit" ? ["Edited"] : [];
    expect((await listing).subscriptions.map((item) => item.name)).toEqual(expected);
  });

  it("summarizes effective enabled costs with per-record yearly, then grouped monthly rounding", async () => {
    useRecordedTimers();
    const { data, ops, store } = setup();
    await ops.createSubscription({ name: "A", price: "0.05", period: "yearly" });
    await ops.createSubscription({ name: "B", price: "0.05", period: "yearly" });
    await ops.createSubscription({ name: "Disabled", price: "99", status: "disabled" });

    expect(await ops.getSpendingSummary()).toEqual({
      totals: [{ currencyCode: "USD", scale: 2, perYear: { decimal: "0.10", amountMinor: 10 }, perMonth: { decimal: "0.01", amountMinor: 1 } }],
      enabledCount: 2,
    });
    await store.setSubscriptionEnabled(data.subscriptions[0].id, false);
    expect((await ops.getSpendingSummary()).totals[0].perYear.amountMinor).toBe(5);
    data.subscriptions[1].price.amountMinor = Number.MAX_SAFE_INTEGER;
    data.subscriptions[1].billingPeriod = "monthly";
    expect(await failure(ops.getSpendingSummary())).toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("keeps archived and built-in currencies with identical labels apart in totals", async () => {
    const { data, ops } = setup();
    await ops.createSubscription({ name: "One", price: "0.01", period: "yearly" });
    await ops.createSubscription({ name: "Two", price: "0.01", period: "yearly" });
    data.customCurrencies.push({ code: "ALT", label: "USD", scale: 2, source: "custom", isArchived: true });
    data.subscriptions[1].price.currencyCode = "ALT";

    expect((await ops.getSpendingSummary()).totals.map((total) => total.currencyCode)).toEqual(["ALT", "USD"]);
  });

  it("discovers archived currencies, usage and the default", async () => {
    const { data, ops } = setup();
    data.customCurrencies.push(
      { code: "ALT", label: "USD", amountMarker: "credits", scale: 8, source: "custom" },
      { code: "OLD", label: "USD", scale: 0, source: "custom", isArchived: true },
    );
    await ops.createSubscription({ name: "Coin", price: "90071992.54740991", currency: "alt", period: "yearly" });

    const { defaultCurrency, currencies } = await ops.listCurrencies();

    expect(defaultCurrency).toBe("USD");
    expect(currencies.find((c) => c.code === "OLD")).toMatchObject({ archived: true, selectable: false, usedBy: 0 });
    expect(currencies.find((c) => c.code === "ALT")).toMatchObject({ usedBy: 1, scale: 8, source: "custom" });
    expect(currencies.find((c) => c.code === "USD")).toMatchObject({ isDefault: true, source: "builtin" });
  });
});

it("keeps the original price scale when a queued currency edit follows a subscription update", async () => {
  const { ops } = setup();
  const { currency } = await ops.createCustomCurrency({ label: "CREDITS", scale: 2 });
  const { subscription } = await ops.createSubscription({ name: "Service", price: "12.34", currency: currency.code! });

  const [update] = await Promise.all([
    ops.updateSubscription({ id: subscription.id!, price: "25", currency: "USD" }),
    ops.updateCustomCurrency({ code: currency.code!, scale: 0 }),
  ]);

  expect(update.previous?.price).toMatchObject({ decimal: "12.34", amountMinor: 1234, scale: 2 });
});

describe("agent writes", () => {
  it("creates from agent fields and edits an exact opaque id, preserving omitted fields", async () => {
    const { data, ops, save } = setup();
    const created = await ops.createSubscription({ name: "Netflix", price: "12,3400", url: "example.com", startDate: "2026-01-01" });
    expect(created).toMatchObject({
      changed: true, dryRun: false,
      subscription: { name: "Netflix", period: "monthly", status: "enabled", url: "https://example.com/",
        price: { decimal: "12.34", amountMinor: 1234, currencyCode: "USD", scale: 2 } },
    });
    const id = " opaque/短 id "; data.subscriptions[0].id = id;

    expect(await failure(ops.updateSubscription({ id: id.trim(), name: "wrong" }))).toMatchObject({ code: "NOT_FOUND" });
    const edited = await ops.updateSubscription({ id, name: "Family", url: null });
    expect(edited.subscription).toMatchObject({ id, name: "Family", url: null, startDate: "2026-01-01", price: { amountMinor: 1234 } });
    expect(edited.previous).toMatchObject({ id, name: "Netflix", url: "https://example.com/" });

    const saves = save.mock.calls.length;
    expect((await ops.updateSubscription({ id, price: "12.3400", currency: "usd" })).changed).toBe(false);
    expect(save).toHaveBeenCalledTimes(saves);
    expect((await ops.updateSubscription({ id, startDate: null })).subscription.startDate).toBeNull();
  });

  it.each([
    { days: 1.5, period: "custom" as const }, { price: "1e2" }, { price: "-1" }, { price: "0.001" },
    { startDate: "2026-02-30" }, { url: "javascript:alert(1)" }, { url: " " }, { name: " " },
    { currency: "NOPE" },
  ])("rejects malformed create input %j without changing state", async (input) => {
    const { data, ops, save } = setup();
    const before = JSON.stringify(data);

    const error = await failure(ops.createSubscription({ name: "Service", price: "1", ...input }));

    expect(["INVALID_ARGUMENT", "VALIDATION_FAILED"]).toContain(error.code);
    expect(JSON.stringify(data)).toBe(before);
    expect(save).not.toHaveBeenCalled();
  });

  it("names the startDate field in agent vocabulary", async () => {
    const { ops } = setup();

    expect(await failure(ops.createSubscription({ name: "Service", price: "1", startDate: "nope" })))
      .toMatchObject({ field: "startDate" });
  });

  it("previews without id allocation or saves and enforces period dependencies", async () => {
    const { data, ops, save, store } = setup();
    const ids = vi.spyOn(crypto, "randomUUID");
    const before = JSON.stringify(data);

    const preview = await ops.createSubscription({ name: "Preview", price: "0", dryRun: true });

    expect(preview).toMatchObject({ dryRun: true, changed: true, subscription: { id: null } });
    expect(ids).not.toHaveBeenCalled(); ids.mockRestore();
    expect(JSON.stringify(data)).toBe(before); expect(save).not.toHaveBeenCalled();

    const id = (await ops.createSubscription({ name: "Custom", price: "1", period: "custom", days: 10 })).subscription.id!;
    expect((await ops.updateSubscription({ id, period: "custom" })).changed).toBe(false);
    expect((await ops.updateSubscription({ id, period: "weekly" })).subscription.days).toBeNull();
    expect(await failure(ops.updateSubscription({ id, period: "custom" }))).toMatchObject({ code: "VALIDATION_FAILED", field: "days" });
    expect(await failure(ops.updateSubscription({ id }))).toMatchObject({ code: "INVALID_ARGUMENT" });
    store.dispose();
    expect(await failure(ops.createSubscription({ name: "Late", price: "1" }))).toMatchObject({ code: "UNAVAILABLE" });
  });

  it("previews a status change on a pending disable without side effects; a commit consumes it", async () => {
    useRecordedTimers();
    const { data, ops, store, save } = setup();
    const id = (await ops.createSubscription({ name: "Grace", price: "1" })).subscription.id!;
    await store.setSubscriptionEnabled(id, false);
    const before = JSON.stringify(data); const timers = vi.getTimerCount(); const saves = save.mock.calls.length;

    expect(await ops.updateSubscription({ id, status: "enabled", dryRun: true })).toMatchObject({
      changed: true, dryRun: true, subscription: { status: "enabled", effectiveStatus: "enabled", inDisableGracePeriod: false },
    });
    expect(JSON.stringify(data)).toBe(before); expect(vi.getTimerCount()).toBe(timers); expect(save).toHaveBeenCalledTimes(saves);

    expect(await ops.updateSubscription({ id, status: "disabled", name: "Disabled" })).toMatchObject({
      changed: true, subscription: { status: "disabled", effectiveStatus: "disabled", inDisableGracePeriod: false },
    });
    expect(save).toHaveBeenCalledTimes(saves + 1); expect(vi.getTimerCount()).toBe(0);
  });

  it("reports the previous record's pending disable in its effective status", async () => {
    useRecordedTimers();
    const { ops, store } = setup();
    const id = (await ops.createSubscription({ name: "Grace", price: "1" })).subscription.id!;
    await store.setSubscriptionEnabled(id, false);

    const { previous } = await ops.updateSubscription({ id, name: "Renamed" });

    expect(previous).toMatchObject({ status: "enabled", effectiveStatus: "disabled", inDisableGracePeriod: true, nextPaymentDate: null });
  });

  it("reports a removed default currency as the default it was", async () => {
    const { data, ops } = setup();
    const code = (await ops.createCustomCurrency({ label: "Pts", scale: 0 })).currency.code!;
    data.settings.defaultCurrency = code;

    for (const dryRun of [true, false]) {
      const removed = await ops.deleteCustomCurrency(code, { dryRun });
      expect(removed).toMatchObject({ defaultCurrency: "USD", currency: { code, isDefault: true } });
    }
  });

  it("runs an update issued during an unresolved GUI delete against the settled record", async () => {
    const saves = saveGate(pendingReleases, 2);
    const { data, ops, store } = setup(saves.save);
    const id = (await ops.createSubscription({ name: "Temp", price: "1" })).subscription.id!;
    const deleting = store.deleteSubscription(id);
    jobs.push(deleting);
    await saves.started;

    // Agent commands never park: they queue and run against whichever dataset settles.
    const updating = ops.updateSubscription({ id, name: "Later" });
    jobs.push(updating);
    await expectStillPending(updating);

    saves.fail(new Error("disk full"));
    await expect(deleting).rejects.toThrow("disk full");
    expect(await updating).toMatchObject({ changed: true, subscription: { name: "Later" } });
    expect(data.subscriptions).toHaveLength(1);
  });

  it("deletes permanently and returns the removed record; previews keep it", async () => {
    const { data, ops } = setup();
    const id = (await ops.createSubscription({ name: "Gone", price: "3" })).subscription.id!;

    expect(await ops.deleteSubscription(id, { dryRun: true })).toMatchObject({ dryRun: true, deleted: { id, name: "Gone" } });
    expect(data.subscriptions).toHaveLength(1);
    expect(await ops.deleteSubscription(id)).toMatchObject({ dryRun: false, deleted: { id, name: "Gone" } });
    expect(data.subscriptions).toEqual([]);
    expect(await failure(ops.deleteSubscription(id))).toMatchObject({ code: "NOT_FOUND", field: "id" });
  });

  it("assigns archived currencies only when a record already uses them", async () => {
    const { data, ops } = setup();
    data.customCurrencies.push({ code: "OLD", label: "OLD", scale: 0, source: "custom", isArchived: true });
    const id = (await ops.createSubscription({ name: "Coin", price: "1" })).subscription.id!;

    expect(await failure(ops.createSubscription({ name: "Archived", price: "1", currency: "OLD" })))
      .toMatchObject({ code: "VALIDATION_FAILED" });
    data.subscriptions[0].price = { amountMinor: 1, currencyCode: "OLD" };
    expect((await ops.updateSubscription({ id, currency: "old", price: "2" })).subscription.price.currencyCode).toBe("OLD");
  });

  it("manages custom currencies end to end", async () => {
    const { ops } = setup();

    const preview = await ops.createCustomCurrency({ label: "Points", scale: 0, dryRun: true });
    expect(preview.currency).toMatchObject({ code: null, label: "POINTS" });
    const created = await ops.createCustomCurrency({ label: "Points", amountMarker: "pt", scale: 0 });
    const code = created.currency.code!;
    await ops.createSubscription({ name: "Loyalty", price: "100", currency: code });

    const updated = await ops.updateCustomCurrency({ code, label: "Miles", amountMarker: null });
    expect(updated).toMatchObject({ changed: true, currency: { label: "MILES", amountMarker: null, usedBy: 1 }, previous: { label: "POINTS" } });
    expect(await failure(ops.updateCustomCurrency({ code }))).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await failure(ops.updateCustomCurrency({ code, scale: 2 }))).toMatchObject({ code: "VALIDATION_FAILED", field: "scale" });

    const removed = await ops.deleteCustomCurrency(code);
    expect(removed).toMatchObject({ outcome: "archived", defaultCurrency: "USD", currency: { code, usedBy: 1 } });
    expect((await ops.listCurrencies()).currencies.find((c) => c.code === code)).toMatchObject({ archived: true });
  });
});

describe("agent error mapping", () => {
  it.each([false, true])("hides and logs an unexpected failure, wrapped=%s", async (wrapped) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ops, store } = setup();
    const cause = new Error("private host detail");
    const thrown = wrapped ? new StoreCommandError("INTERNAL_ERROR", "The command failed.", undefined, cause) : cause;
    vi.spyOn(store, "readSnapshot").mockRejectedValueOnce(thrown);

    const error = await failure(ops.listSubscriptions());

    expect(error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(error)).not.toContain("private host detail");
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), thrown);
  });

  it("returns save errors without notices or causes and logs them once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const notices = Notice as unknown as { messages: string[]; reset(): void }; notices.reset();
    const cause = new Error("private path");
    const { ops } = setup(async () => { throw cause; });

    const error = await failure(ops.createSubscription({ name: "Fail", price: "1" }));

    expect(error).toMatchObject({ code: "SAVE_FAILED" });
    expect(JSON.stringify(error)).not.toContain("private path");
    expect(notices.messages).toEqual([]);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ code: "SAVE_FAILED", cause }));
  });

  it("does not log ordinary input errors", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(toAgentErrorDetail(new AgentError("INVALID_ARGUMENT", "bad", "name"), "x"))
      .toEqual({ code: "INVALID_ARGUMENT", message: "bad", field: "name" });
    expect(log).not.toHaveBeenCalled();
  });
});
