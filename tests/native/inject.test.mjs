// Regression tests for the test-only save gate in lib/inject.mjs.
// The page probes run in-process against a fake CDP page and stubbed
// `app`/`window` globals, so the gate's instance-ownership contract is
// verified without a live Obsidian renderer.
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { installFixedDate, restoreRealDate, SaveGate, SAVE_GATE_FAIL_MESSAGE } from "./lib/inject.mjs";
import { RawEffectLedger } from "./lib/limits.mjs";

const PLUGIN_ID = "subscription-calculator";

const fakePage = () => ({ evaluate: (probe, arg) => Promise.resolve(probe(arg)) });

const makeOwnPlugin = () => {
  const original = vi.fn(async () => "saved");
  return { instance: { savePluginData: original }, original };
};

const makeProtoPlugin = () => {
  class Prototype {
    async savePluginData() {
      return "saved";
    }
  }
  return { instance: new Prototype(), original: Prototype.prototype.savePluginData };
};

const setPlugin = (instance) => {
  globalThis.app.plugins.plugins[PLUGIN_ID] = instance;
};

const stubEnvironment = () => {
  globalThis.window = new JSDOM("").window;
  globalThis.app = { plugins: { plugins: {} } };
};

afterEach(() => {
  delete globalThis.window;
  delete globalThis.app;
});

describe("save gate ownership", () => {
  it("restores an own savePluginData descriptor on the owning instance", async () => {
    stubEnvironment();
    const { instance, original } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    expect(instance.savePluginData).not.toBe(original);
    await expect(instance.savePluginData()).resolves.toBe("saved");
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true, calls: 1 });
    expect(instance.savePluginData).toBe(original);
    expect(Object.hasOwn(instance, "savePluginData")).toBe(true);
    expect(globalThis.window.__subcalcSmokeGate).toBeUndefined();
  });

  it("removes the own wrapper when the original was inherited", async () => {
    stubEnvironment();
    const { instance, original } = makeProtoPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    expect(Object.hasOwn(instance, "savePluginData")).toBe(true);
    await gate.uninstall();
    expect(Object.hasOwn(instance, "savePluginData")).toBe(false);
    expect(instance.savePluginData).toBe(original);
  });

  it("restores the original on the owner after a reload and reports the mismatch", async () => {
    stubEnvironment();
    const first = makeOwnPlugin();
    setPlugin(first.instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    const reloaded = makeProtoPlugin();
    setPlugin(reloaded.instance);
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true, instanceChanged: true });
    expect(first.instance.savePluginData).toBe(first.original);
    expect(Object.hasOwn(first.instance, "savePluginData")).toBe(true);
    expect(Object.hasOwn(reloaded.instance, "savePluginData")).toBe(false);
    expect(reloaded.instance.savePluginData).toBe(reloaded.original);
    expect(globalThis.window.__subcalcSmokeGate).toBeUndefined();
  });

  it("does not overwrite an unrelated replacement on the owner", async () => {
    stubEnvironment();
    const { instance } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    const foreign = async () => "foreign";
    instance.savePluginData = foreign;
    await expect(gate.uninstall()).rejects.toThrow(/wrapper/i);
    expect(instance.savePluginData).toBe(foreign);
    expect(globalThis.window.__subcalcSmokeGate).toBeUndefined();
  });

  it("rejects stale gate state that belongs to another instance", async () => {
    stubEnvironment();
    const first = makeOwnPlugin();
    setPlugin(first.instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    // The true owner still short-circuits a second install.
    await expect(new SaveGate(fakePage()).install("hold")).resolves.toBeUndefined();
    const reloaded = makeOwnPlugin();
    setPlugin(reloaded.instance);
    await expect(new SaveGate(fakePage()).install("hold")).rejects.toThrow(/stale/i);
    // Cleanup still restores the true owner and reports the registry mismatch.
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true, instanceChanged: true });
    expect(first.instance.savePluginData).toBe(first.original);
    expect(reloaded.instance.savePluginData).toBe(reloaded.original);
  });

  it("rejects a same-owner install whose wrapper was replaced", async () => {
    stubEnvironment();
    const { instance } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    const foreign = async () => "foreign";
    instance.savePluginData = foreign;
    await expect(new SaveGate(fakePage()).install("hold")).rejects.toThrow(/wrapper/i);
    expect(instance.savePluginData).toBe(foreign);
  });

  it("surfaces a page.evaluate rejection and allows a retry to succeed", async () => {
    stubEnvironment();
    const { instance } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("pass");
    gate.page = { evaluate: () => Promise.reject(new Error("page closed")) };
    await expect(gate.uninstall()).rejects.toThrow(/page closed/);
    expect(gate.installed).toBe(true);
    gate.page = fakePage();
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true });
    expect(gate.installed).toBe(false);
  });

  it("keeps hold mode deferring the underlying save until release", async () => {
    stubEnvironment();
    const { instance } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("hold");
    let settled = false;
    const savePromise = instance.savePluginData().then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    await gate.releaseAll();
    await expect(savePromise).resolves.toBe("saved");
    await gate.uninstall();
  });

  it("rejects fail-mode saves before the original runs and settles them at once", async () => {
    stubEnvironment();
    const { instance, original } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(fakePage());
    await gate.install("fail");
    original.mockClear();
    await expect(instance.savePluginData()).rejects.toThrow(SAVE_GATE_FAIL_MESSAGE);
    expect(original).not.toHaveBeenCalled();
    expect(await gate.calls()).toBe(1);
    // Zero in-flight saves proves the failing save settled instead of queuing.
    await expect(gate.awaitSettlement(50)).resolves.toBeUndefined();
    await gate.setMode("pass");
    await expect(instance.savePluginData()).resolves.toBe("saved");
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true, calls: 2 });
    expect(instance.savePluginData).toBe(original);
  });
});

describe("raw Date injection effects", () => {
  it("tracks late install and timed-out restore until cleanup is verified", async () => {
    let resolveInstall;
    let resolveRestore;
    let fixedDateInstalled = false;
    const install = new Promise((resolve) => { resolveInstall = resolve; }).then((result) => {
      fixedDateInstalled = true;
      return result;
    });
    const restore = new Promise((resolve) => { resolveRestore = resolve; }).then((result) => {
      fixedDateInstalled = false;
      return result;
    });
    let evaluations = 0;
    const page = { isClosed: () => false, evaluate: () => (++evaluations === 1 ? install : restore) };
    const effects = new RawEffectLedger();

    await expect(installFixedDate(page, 123, effects, 20)).resolves.toMatchObject({ ok: false });
    expect(effects.snapshot()).toContainEqual({ label: "Date injection install", settled: false, timedOut: true });
    resolveInstall({ ok: true });
    await effects.waitForSettlement(100);
    expect(fixedDateInstalled).toBe(true);

    await expect(restoreRealDate(page, effects, 20)).resolves.toMatchObject({ ok: false });
    const unresolvedBeforeLateRestore = await effects.waitForSettlement(20);
    expect(unresolvedBeforeLateRestore).toEqual(["Date injection restore"]);
    const cleanupWasIncomplete = unresolvedBeforeLateRestore.length > 0;
    resolveRestore({ ok: true });
    await effects.waitForSettlement(100);
    expect(fixedDateInstalled).toBe(false);
    expect(cleanupWasIncomplete).toBe(true);
  });
});

// Page whose probe really runs (the page applies the call) but whose response
// never comes back: the exact shape of a hung renderer evaluation.
const lostResponsePage = () => ({
  evaluate: (probe, arg) => {
    try {
      probe(arg);
    } catch {
      // install failures surface through cleanup, not here
    }
    return new Promise(() => {});
  },
});

describe("bounded gate operations", () => {
  it("rejects a hung install instead of waiting forever", async () => {
    stubEnvironment();
    const { instance } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate({ evaluate: () => new Promise(() => {}) }, () => {}, { evalTimeoutMs: 25 });
    await expect(gate.install("hold")).rejects.toThrow(/timed out/);
    expect(gate.installed).toBe(false);
    expect(gate.installAttempted).toBe(true);
  });

  it("still uninstalls a wrapper whose install response was lost", async () => {
    stubEnvironment();
    const { instance, original } = makeOwnPlugin();
    setPlugin(instance);
    const gate = new SaveGate(lostResponsePage(), () => {}, { evalTimeoutMs: 25 });
    await expect(gate.install("hold")).rejects.toThrow(/timed out/);
    expect(instance.savePluginData).not.toBe(original);
    gate.page = fakePage();
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true });
    expect(instance.savePluginData).toBe(original);
    // A second uninstall seeing no state proves the gate state was really deleted.
    await expect(gate.uninstall()).resolves.toMatchObject({ ok: true, already: true });
  });

  it("fails settlement on a lost page connection instead of reading zero", async () => {
    stubEnvironment();
    const gate = new SaveGate({ evaluate: () => Promise.reject(new Error("CDP connection lost")) }, () => {}, {
      evalTimeoutMs: 25,
    });
    gate.installed = true;
    await expect(gate.awaitSettlement(100)).rejects.toThrow(/could not be observed: CDP connection lost/);
  });

  it("rejects a hung settlement probe instead of treating it as settled", async () => {
    stubEnvironment();
    const gate = new SaveGate({ evaluate: () => new Promise(() => {}) }, () => {}, { evalTimeoutMs: 25 });
    gate.installed = true;
    await expect(gate.awaitSettlement(1000)).rejects.toThrow(/could not be observed/);
  });

  it("skips uninstall when no install was ever attempted", async () => {
    stubEnvironment();
    const gate = new SaveGate(fakePage());
    expect(gate.installAttempted).toBe(false);
    await expect(gate.uninstall()).resolves.toBeUndefined();
  });
});
