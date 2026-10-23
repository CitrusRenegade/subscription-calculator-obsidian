import { afterEach, describe, expect, it, vi } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { Fixtures } from "./lib/fixtures.mjs";
import { RawEffectLedger } from "./lib/limits.mjs";
import { ScenarioBlocked } from "./lib/steps.mjs";
import {
  blockedSectionsAfterCleanupFailure,
  closeLeftoverDialogs,
  settleDialogsAndRestore,
} from "./run-native-smoke.mjs";
import { switchLeafAwayAndBack } from "./scenarios/s5-date-refresh.mjs";

describe("native cleanup observation", () => {
  it.each(["open", "close"])("keeps a timed-out settings %s operation visible until its raw evaluation settles", async (action) => {
    let resolveRaw;
    const rawEvaluation = new Promise((resolve) => { resolveRaw = resolve; });
    const effects = new RawEffectLedger();
    const page = {
      evaluate: async (source) => {
        if (source.includes("const marker =")) return { ok: false, error: "no open settings popout" };
        return rawEvaluation;
      },
      context: () => ({ pages: () => [] }),
    };
    const fixtures = new Fixtures(page, {}, null, effects, { evalTimeoutMs: 20, cleanupTimeoutMs: 20 });
    if (action === "close") fixtures.settingsPage = { isClosed: () => false };
    const operation = action === "open" ? fixtures.openSettings() : fixtures.closeSettings();
    await expect(operation).rejects.toThrow(/timed out/);
    const cleanup = await fixtures.restore();
    expect(cleanup).toMatchObject({ complete: false });
    const skipped = blockedSectionsAfterCleanupFailure([{ id: "next", title: "next scenario" }], "previous");
    expect(skipped).toMatchObject([{ id: "next", status: "Blocked", cleanup: null }]);
    expect(effects.snapshot()).toContainEqual({
      label: `settings window ${action}`,
      settled: false,
      timedOut: true,
    });

    // The reported cleanup result stays incomplete even if CDP returns later.
    resolveRaw(undefined);
    await effects.waitForSettlement(100);
    expect(effects.unresolved()).toEqual([]);
    await expect(fixtures.restore()).resolves.toMatchObject({ complete: false });
  });

  afterEach(() => vi.useRealTimers());

  it("does not treat an uninspectable modal as closed", async () => {
    const page = {
      isClosed: () => false,
      locator: () => ({ isVisible: async () => { throw new Error("renderer unavailable"); } }),
    };
    await expect(closeLeftoverDialogs(page)).rejects.toThrow("renderer unavailable");
  });

  it("keeps the owned popout reference when close cannot be confirmed", async () => {
    vi.useFakeTimers();
    try {
      const fixtures = new Fixtures({ evaluate: async () => undefined }, {});
      const popout = { isClosed: () => false };
      fixtures.settingsPage = popout;
      const closed = expect(fixtures.closeSettings()).rejects.toThrow("remained open");
      await vi.advanceTimersByTimeAsync(5000);
      await closed;
      expect(fixtures.settingsPage).toBe(popout);
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes absent settings from an uninspectable owned target", async () => {
    const fixtures = new Fixtures({ evaluate: async () => ({ ok: false, error: "no open settings popout" }) }, {});
    await expect(fixtures.findOwnedSettingsPopout()).resolves.toBeNull();
    fixtures.page = {
      evaluate: async (source) => source.includes("const marker =") ? { ok: true, marker: "owned" } : true,
      context: () => ({ pages: () => [{ isClosed: () => false, evaluate: async () => { throw new Error("cannot inspect"); } }] }),
    };
    await expect(fixtures.findOwnedSettingsPopout({ allowMissing: true })).rejects.toThrow("ownership could not be inspected");
  });
});

/**
 * Fake pages for the runner cleanup path: a main page plus this vault's own
 * settings popout, wired for the marker-claim protocol the fixtures use.
 */
function makeOwnedSettingsEnv({ popoutDialog = null, mainModal = null, openEvaluate = null } = {}) {
  const state = {
    marker: null,
    popoutClosed: false,
    popoutDialog,
    claimMode: "ok", // "none" | "ok" | "throw"
    claimError: null,
    mainModal: mainModal ?? (() => false),
    popoutModal: () => state.popoutDialog !== null,
    openEvaluate,
  };
  const journal = [];
  const queries = [];
  const mainEvaluates = [];

  const popoutPage = {
    isClosed: () => state.popoutClosed,
    setDefaultTimeout: () => undefined,
    keyboard: { press: async (key) => journal.push(`popout:${key}`) },
    locator: (selector) => {
      queries.push(`popout:${selector}`);
      if (selector === ".modal .subscription-calculator-modal") {
        return { isVisible: async () => state.popoutModal() };
      }
      if (selector === ".subscription-calculator-discard-actions") {
        return {
          isVisible: async () => state.popoutDialog !== null,
          getByRole: (role, { name } = {}) => ({
            first: () => ({
              isVisible: async () => state.popoutDialog !== null,
              click: async () => {
                journal.push(name instanceof RegExp && name.test("Discard changes") ? "popout:discard-click" : "popout:cancel-click");
                state.popoutDialog = null;
              },
            }),
          }),
        };
      }
      return { isVisible: async () => false };
    },
    evaluate: async (source) => {
      if (source.includes("delete window.__subcalcSettingsOwner")) return true;
      if (source.includes("__subcalcSettingsOwner")) return { marker: state.marker };
      return true;
    },
  };

  const mainPage = {
    isClosed: () => false,
    keyboard: { press: async (key) => journal.push(`main:${key}`) },
    context: () => ({ pages: () => [popoutPage] }),
    locator: (selector) => {
      queries.push(selector);
      if (selector === ".modal .subscription-calculator-modal") {
        return { isVisible: async () => state.mainModal() };
      }
      return { isVisible: async () => false };
    },
    evaluate: async (source) => {
      mainEvaluates.push(source);
      if (source.includes("const marker =")) {
        if (state.claimMode === "throw") throw state.claimError ?? new Error("claim failed");
        if (state.claimMode === "none") return { ok: false, error: "no open settings popout" };
        state.marker = `marker-${Math.random().toString(36).slice(2)}`;
        return { ok: true, marker: state.marker };
      }
      if (source.includes("app.setting.close")) {
        journal.push("main:app-setting-close");
        state.popoutClosed = true;
        return undefined;
      }
      if (source.includes("app.setting.open")) {
        return state.openEvaluate ? state.openEvaluate() : undefined;
      }
      return true; // ownership marker clears
    },
  };

  return { state, journal, queries, mainEvaluates, mainPage, popoutPage };
}

describe("pre-existing window ownership", () => {
  it("records a pre-existing dirty settings window and leaves it untouched when the scenario blocks before starting", async () => {
    const env = makeOwnedSettingsEnv({ popoutDialog: "discard-confirm" });
    const fixtures = new Fixtures(env.mainPage, {}, null, new RawEffectLedger());
    const baseline = await fixtures.recordOwnershipBaseline();
    expect(baseline).toMatchObject({ inspectable: true, mainPluginModal: false, settingsPopout: true });

    // The scenario never started (readiness Block): nothing may be adopted,
    // discarded, or closed — not the pre-existing draft, not its window.
    const problems = [];
    const { cleanup } = await settleDialogsAndRestore({
      page: env.mainPage,
      fixtures,
      effects: new RawEffectLedger(),
      baseline,
      problems,
    });
    expect(cleanup).toMatchObject({ complete: true });
    expect(problems).toEqual([]);
    expect(env.journal).toEqual([]);
    expect(env.state.popoutClosed).toBe(false);
    expect(env.mainEvaluates.filter((source) => source.includes("app.setting.close"))).toEqual([]);
  });

  it("blocks openSettings on a pre-existing settings window instead of closing it", async () => {
    const env = makeOwnedSettingsEnv({});
    const fixtures = new Fixtures(env.mainPage, {}, null, new RawEffectLedger(), { evalTimeoutMs: 30, cleanupTimeoutMs: 30 });
    fixtures.ownershipBaseline = await fixtures.recordOwnershipBaseline();
    const error = await fixtures.openSettings().catch((caught) => caught);
    expect(error).toBeInstanceOf(ScenarioBlocked);
    expect(error.message).toMatch(/settings window open that this scenario did not open/);
    expect(env.mainEvaluates.filter((source) => source.includes("app.setting."))).toEqual([]);
    expect(env.state.popoutClosed).toBe(false);
  });

  it("reports a timed-out open as unreconcilable when the claim becomes uninspectable", async () => {
    const env = makeOwnedSettingsEnv({});
    const effects = new RawEffectLedger();
    const fixtures = new Fixtures(env.mainPage, {}, null, effects, { evalTimeoutMs: 30, cleanupTimeoutMs: 30 });
    fixtures.ownershipBaseline = { inspectable: true, mainPluginModal: false, settingsPopout: false };
    await expect(effects.run(() => sleep(80), "settings window open", 15)).rejects.toThrow(/timed out/);
    env.state.claimMode = "throw";
    env.state.claimError = new Error("renderer unavailable");
    await effects.waitForSettlement(400);
    const cleanup = await fixtures.restore();
    expect(cleanup.complete).toBe(false);
    expect(cleanup.problems.join(" ")).toMatch(/could not be identified after its timed-out open/);
    expect(env.mainEvaluates.filter((source) => source.includes("app.setting.close"))).toEqual([]);
  });

  it("does not adopt a discovered popout when the baseline already recorded one", async () => {
    const env = makeOwnedSettingsEnv({});
    const effects = new RawEffectLedger();
    const fixtures = new Fixtures(env.mainPage, {}, null, effects, { evalTimeoutMs: 30, cleanupTimeoutMs: 30 });
    fixtures.ownershipBaseline = { inspectable: true, mainPluginModal: false, settingsPopout: true };
    await expect(effects.run(() => sleep(80), "settings window open", 15)).rejects.toThrow(/timed out/);
    await effects.waitForSettlement(400);
    const cleanup = await fixtures.restore();
    expect(cleanup.complete).toBe(false);
    expect(cleanup.problems.join(" ")).toMatch(/pre-existing settings window/);
    expect(env.mainEvaluates.filter((source) => source.includes("app.setting.close"))).toEqual([]);
    expect(env.state.popoutClosed).toBe(false);
  });

  it("blocks openSettings from the baseline before any open dispatch when the popout page is not enumerable", async () => {
    const evaluates = [];
    const page = {
      evaluate: async (source) => {
        evaluates.push(source);
        return source.includes("const marker =") ? { ok: true, marker: "m1" } : true;
      },
      context: () => ({ pages: () => [] }),
    };
    const fixtures = new Fixtures(page, {}, null, new RawEffectLedger(), { evalTimeoutMs: 30, cleanupTimeoutMs: 30 });
    fixtures.ownershipBaseline = { inspectable: true, mainPluginModal: false, settingsPopout: true };
    const error = await fixtures.openSettings().catch((caught) => caught);
    expect(error).toBeInstanceOf(ScenarioBlocked);
    expect(error.message).toMatch(/settings window open that this scenario did not open/);
    expect(evaluates.join("\n")).not.toContain("app.setting.open");
  });

  it("blocks openSettings when a positive ownership claim has no attributable page", async () => {
    const evaluates = [];
    const page = {
      evaluate: async (source) => {
        evaluates.push(source);
        return source.includes("const marker =") ? { ok: true, marker: "m1" } : true;
      },
      context: () => ({ pages: () => [] }),
    };
    const fixtures = new Fixtures(page, {}, null, new RawEffectLedger(), { evalTimeoutMs: 30, cleanupTimeoutMs: 30 });
    fixtures.ownershipBaseline = { inspectable: true, mainPluginModal: false, settingsPopout: false };
    const error = await fixtures.openSettings().catch((caught) => caught);
    expect(error).toBeInstanceOf(ScenarioBlocked);
    expect(error.message).toMatch(/settings window state could not be confirmed/);
    expect(evaluates.join("\n")).not.toContain("app.setting.open");
  });

  it("marks a timed-out open unconfirmed when the positive claim has no attributable page", async () => {
    const page = {
      evaluate: async (source) => (source.includes("const marker =") ? { ok: true, marker: "m1" } : true),
      context: () => ({ pages: () => [] }),
    };
    const effects = new RawEffectLedger();
    const fixtures = new Fixtures(page, {}, null, effects, { evalTimeoutMs: 30, cleanupTimeoutMs: 30 });
    fixtures.ownershipBaseline = { inspectable: true, mainPluginModal: false, settingsPopout: false };
    await expect(effects.run(() => sleep(80), "settings window open", 15)).rejects.toThrow(/timed out/);
    await effects.waitForSettlement(400);
    const cleanup = await fixtures.restore();
    expect(cleanup.complete).toBe(false);
    expect(cleanup.problems.join(" ")).toMatch(/could not be identified after its timed-out open/);
    expect(cleanup.problems.join(" ")).toMatch(/no owned CDP page could be verified/);
  });
});

describe("gated dialog cleanup and fixture restoration", () => {
  it("aborts the abandoned dialog loop and never clicks the fixture prompt that replaced the stale dialog", async () => {
    const env = makeOwnedSettingsEnv({});
    let resolveStaleModal;
    env.state.mainModal = () => new Promise((resolve) => { resolveStaleModal = resolve; });
    const effects = new RawEffectLedger();
    const fixtures = new Fixtures(env.mainPage, {}, null, effects);
    fixtures.createdSubscriptions.push({ name: "SMOKE late", id: null });
    const problems = [];
    const pending = settleDialogsAndRestore({
      page: env.mainPage,
      fixtures,
      effects,
      baseline: { inspectable: true, mainPluginModal: false, settingsPopout: false },
      problems,
      timeoutMs: 100,
    });
    // The cleanup bound expires while the stale modal visibility hangs; the page
    // then recovers into a fixture-deletion dialog. The fenced loop must stop at
    // its next boundary instead of clicking the new prompt.
    await sleep(150);
    resolveStaleModal(true);
    const { cleanup } = await pending;
    expect(cleanup).toMatchObject({ complete: false });
    expect(env.journal).toEqual([]);
    expect(env.queries).not.toContain(".subscription-calculator-discard-actions");
    expect(problems.join(" ")).toMatch(/timed out/);
    // Registered intent reported instead of a risky restoration; the persisted
    // deletion never ran, so no delete problems exist either.
    expect(problems.join(" ")).toMatch(/registered fixture subscription "SMOKE late" was not removed/);
    expect(problems.join(" ")).not.toMatch(/delete subscription/);
    // The runner retained the original loop in the ledger and its settlement.
    await effects.waitForSettlement(400);
    expect(effects.snapshot()).toContainEqual({ label: "main page dialog cleanup", settled: true, timedOut: true });
    expect(blockedSectionsAfterCleanupFailure([{ id: "next", title: "next" }], "current"))
      .toMatchObject([{ id: "next", status: "Blocked", cleanup: null }]);
  });

  it("skips the settings popout pass and restoration while the main pass is unconfirmed", async () => {
    const env = makeOwnedSettingsEnv({ popoutDialog: "discard-confirm" });
    let resolveStaleModal;
    env.state.mainModal = () => new Promise((resolve) => { resolveStaleModal = resolve; });
    const effects = new RawEffectLedger();
    const fixtures = new Fixtures(env.mainPage, {}, null, effects);
    fixtures.settingsPage = env.popoutPage;
    const problems = [];
    const pending = settleDialogsAndRestore({
      page: env.mainPage,
      fixtures,
      effects,
      baseline: { inspectable: true, mainPluginModal: false, settingsPopout: false },
      problems,
      timeoutMs: 100,
    });
    await sleep(150);
    resolveStaleModal(true);
    const { cleanup } = await pending;
    expect(cleanup).toMatchObject({ complete: false });
    expect(env.journal).toEqual([]);
    expect(problems.join(" ")).toMatch(/timed out/);
    expect(problems.join(" ")).toMatch(/settings window opened by this run is still open/);
  });

  it("discards a stale dialog only in the suite-owned popout and then restores", async () => {
    const env = makeOwnedSettingsEnv({ popoutDialog: "discard-confirm" });
    const fixtures = new Fixtures(env.mainPage, {}, null, new RawEffectLedger());
    fixtures.settingsPage = env.popoutPage;
    const problems = [];
    const { cleanup } = await settleDialogsAndRestore({
      page: env.mainPage,
      fixtures,
      effects: new RawEffectLedger(),
      baseline: { inspectable: true, mainPluginModal: false, settingsPopout: false },
      problems,
    });
    expect(cleanup).toMatchObject({ complete: true });
    expect(problems).toEqual([]);
    expect(env.journal).toEqual(["popout:discard-click", "main:app-setting-close"]);
    expect(env.state.popoutClosed).toBe(true);
  });
});

describe("date refresh distinct leaf precondition", () => {
  it("blocks before returning when the alternate leaf click did not activate it", async () => {
    let ribbonClicks = 0;
    const alternate = {
      first() { return this; },
      isVisible: async () => true,
      locator: () => ({ isVisible: async () => true, click: async () => undefined }),
      evaluate: async () => false,
    };
    const page = { locator: (selector) => selector.includes("workspace-leaf-content")
      ? alternate : { click: async () => { ribbonClicks += 1; } } };
    await expect(switchLeafAwayAndBack(page)).rejects.toThrow("could not be activated");
    expect(ribbonClicks).toBe(0);
  });
});
