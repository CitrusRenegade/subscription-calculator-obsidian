import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { Fixtures } from "./lib/fixtures.mjs";
import { ScenarioBlocked, StepFailure, requirePrecondition, scenarioStatusOf } from "./lib/steps.mjs";
import { getReadinessProblems } from "./lib/readiness.mjs";

const readyBackgroundWindow = {
  native: { visible: true, minimized: false, focused: false },
  renderer: { visible: true, rafAlive: true },
};

describe("native smoke readiness", () => {
  it("classifies a timed-out readiness probe as Blocked while post-ready assertions stay Failed", async () => {
    let error;
    try {
      await requirePrecondition("renderer readiness", () => Promise.reject(new Error("probe timed out")));
    } catch (caught) {
      error = caught;
    }
    expect(scenarioStatusOf(error)).toBe("Blocked");
    expect(scenarioStatusOf(new StepFailure("assertion failed after readiness"))).toBe("Failed");
  });

  it("allows a visible, painting renderer when another app owns native foreground focus", () => {
    expect(getReadinessProblems(readyBackgroundWindow)).toEqual([]);
  });

  it.each([
    ["hidden native window", { native: { visible: false, minimized: false }, renderer: { visible: true, rafAlive: true } }],
    ["minimized native window", { native: { visible: true, minimized: true }, renderer: { visible: true, rafAlive: true } }],
    ["hidden renderer", { native: { visible: true, minimized: false }, renderer: { visible: false, rafAlive: true } }],
    ["non-painting renderer", { native: { visible: true, minimized: false }, renderer: { visible: true, rafAlive: false } }],
  ])("blocks a %s", (_description, state) => {
    expect(getReadinessProblems(state)).not.toEqual([]);
  });

  it("still reports Blocked when a modal fails to focus its expected input", async () => {
    const document = new JSDOM('<div id="modal"><button>Cancel</button></div>').window.document;
    const modal = document.querySelector("#modal");
    modal.querySelector("button").focus();
    const locator = { evaluate: (probe, expected) => probe(modal, expected) };

    await expect(
      Fixtures.prototype.expectInitialFocus.call({}, locator, "Name", "Add dialog")
    ).rejects.toBeInstanceOf(ScenarioBlocked);
  });
});

describe("requested placement gating", () => {
  it("blocks the scenario when requested placement did not complete", () => {
    const problems = getReadinessProblems({
      ...readyBackgroundWindow,
      placement: { requested: true, established: false },
    });
    expect(problems.some((problem) => problem.includes("placement"))).toBe(true);
  });

  it("does not require placement for a --skip-place run", () => {
    expect(
      getReadinessProblems({
        ...readyBackgroundWindow,
        placement: { requested: false, established: false },
      })
    ).toEqual([]);
  });

  it("accepts an established requested placement", () => {
    expect(
      getReadinessProblems({
        ...readyBackgroundWindow,
        placement: { requested: true, established: true },
      })
    ).toEqual([]);
  });

  it("still allows a background window without OS foreground focus", () => {
    expect(
      getReadinessProblems({
        ...readyBackgroundWindow,
        placement: { requested: true, established: true },
        native: { visible: true, minimized: false, focused: false },
      })
    ).toEqual([]);
  });
});

describe("post-abort fixture guard", () => {
  it("refuses scenario-driven fixture mutations after an abort", async () => {
    const fixtures = new Fixtures({}, {});
    fixtures.cancel = { cancelled: true };
    await expect(fixtures.addSubscription({ name: "SMOKE late", price: "1.00" })).rejects.toThrow(/aborted/);
    await expect(fixtures.deleteSubscription("SMOKE late")).rejects.toThrow(/aborted/);
    await expect(fixtures.addCustomCurrency({ label: "SMOKE" })).rejects.toThrow(/aborted/);
    await expect(fixtures.setToggleSetting("Total position", "floatingYearlyTotal", true)).rejects.toThrow(/aborted/);
  });

  it("never refuses cleanup restore because of an abort", async () => {
    const fixtures = new Fixtures({}, {});
    fixtures.cancel = { cancelled: true };
    await expect(fixtures.restore()).resolves.toEqual({ complete: true, problems: [] });
  });

  it("keeps a late continuation from mutating after restore starts", async () => {
    const fixtures = new Fixtures({}, {}, { cancelled: false });
    let release;
    let mutations = 0;
    const pending = new Promise((resolve) => { release = resolve; });
    const scenarioContinuation = (async () => {
      await fixtures.mutate(() => pending);
      await fixtures.mutate(() => { mutations += 1; });
    })();
    await Promise.resolve();
    const restore = fixtures.restore();
    release();
    await expect(scenarioContinuation).rejects.toThrow(/cleanup started/);
    await expect(restore).resolves.toMatchObject({ complete: true });
    expect(mutations).toBe(0);
  });
});
