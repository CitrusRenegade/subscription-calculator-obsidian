// Regression tests for the suite's hard bounds: a hung promise must hit its
// timeout, a race loser must never surface as an unhandled rejection, and an
// aborted scenario must stop mutating through late settle. These bounds are
// what keeps the native suite from hanging forever and skipping its cleanup,
// so they are exercised in-process without a live renderer. Vitest fails the
// whole run on any unhandled rejection, which is exactly the property the
// late-settle cases assert.
import { describe, expect, it } from "vitest";
import {
  bounded,
  boundedSteps,
  createCancelGuard,
  DEFAULT_CLEANUP_STEP_TIMEOUT_MS,
  DEFAULT_EVAL_TIMEOUT_MS,
  DEFAULT_SCENARIO_BUDGET_MS,
  runWithBudget,
} from "./lib/limits.mjs";
import { ScenarioTimeout, Steps } from "./lib/steps.mjs";

const flushMicrotasks = async () => {
  // Late settle of a lost race is absorbed by handlers attached at race time,
  // so a few microtask ticks let it land while vitest watches the run for any
  // unhandled rejection.
  for (let tick = 0; tick < 5; tick++) await Promise.resolve();
};

describe("bounded page evaluations", () => {
  it("passes a winning value through", async () => {
    await expect(bounded(Promise.resolve("value"), 1000, "fast probe")).resolves.toBe("value");
  });

  it("rejects a hung promise with its own timeout error", async () => {
    await expect(bounded(new Promise(() => {}), 15, "hung evaluate")).rejects.toThrow(
      "hung evaluate timed out after 15ms"
    );
  });

  it("keeps a late resolve from surfacing after the timeout won", async () => {
    let resolveLate;
    const late = new Promise((resolve) => {
      resolveLate = resolve;
    });
    await expect(bounded(late, 15, "late winner")).rejects.toThrow(/timed out/);
    // The abandoned winner settles long after its race was decided.
    resolveLate("settled after the timeout won");
    await flushMicrotasks();
  });

  it("uses the shared default evaluation bound", () => {
    expect(DEFAULT_EVAL_TIMEOUT_MS).toBe(6000);
  });
});

describe("scenario budget abort", () => {
  it("keeps actual settlement pending after the budget until the abandoned action finishes", async () => {
    let release;
    const pendingAction = new Promise((resolve) => { release = resolve; });
    const { result, settlement } = runWithBudget(pendingAction, 15, "sX-pending-action", createCancelGuard());
    await expect(result).rejects.toBeInstanceOf(ScenarioTimeout);
    await expect(bounded(settlement, 15, "scenario execution settlement")).rejects.toThrow(/timed out/);
    release();
    await expect(settlement).resolves.toEqual({ settled: true });
  });

  it("observes a late scenario failure as settlement without leaking its rejection", async () => {
    let reject;
    const action = new Promise((_, fail) => { reject = fail; });
    const { result, settlement } = runWithBudget(action, 15, "sX-late-error", createCancelGuard());
    await expect(result).rejects.toBeInstanceOf(ScenarioTimeout);
    const error = new Error("late action failed");
    reject(error);
    await expect(settlement).resolves.toEqual({ settled: true, error });
  });

  it("rejects with ScenarioTimeout and cancels the guard at expiry", async () => {
    const guard = createCancelGuard();
    const { result } = runWithBudget(new Promise(() => {}), 15, "sX-hung", guard);
    await expect(result).rejects.toBeInstanceOf(ScenarioTimeout);
    await expect(result).rejects.toThrow(/sX-hung exceeded its .* scenario budget/);
    expect(guard.cancelled).toBe(true);
  });

  it("silences a late rejection of the abandoned scenario run", async () => {
    let rejectLate;
    const abandoned = new Promise((_, reject) => {
      rejectLate = reject;
    });
    const { result } = runWithBudget(abandoned, 15, "sX-late", createCancelGuard());
    await expect(result).rejects.toBeInstanceOf(ScenarioTimeout);
    // An unsilenced abandoned rejection would fail this run as unhandled.
    rejectLate(new Error("the abandoned run failed long after its abort"));
    await flushMicrotasks();
  });

  it("does not cancel the guard when the scenario wins the race", async () => {
    const guard = createCancelGuard();
    const { result } = runWithBudget(Promise.resolve("done"), 5000, "sX-fast", guard);
    await expect(result).resolves.toBe("done");
    expect(guard.cancelled).toBe(false);
  });

  it("keeps a fast winner active after its nominal budget elapses", async () => {
    const guard = createCancelGuard();
    const { result } = runWithBudget(Promise.resolve("done"), 15, "sX-fast-expiry", guard);
    await expect(result).resolves.toBe("done");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(guard.cancelled).toBe(false);
  });

  it("does not cancel the guard when the scenario rejects before expiry", async () => {
    const guard = createCancelGuard();
    const { result } = runWithBudget(Promise.reject(new Error("scenario failed")), 15, "sX-rejected", guard);
    await expect(result).rejects.toThrow("scenario failed");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(guard.cancelled).toBe(false);
  });

  it("lets steps refuse execution after an abort so late settle cannot mutate", async () => {
    const guard = createCancelGuard();
    const steps = new Steps(guard);
    guard.cancel();
    await expect(steps.do("late step", async () => "mutated")).rejects.toBeInstanceOf(ScenarioTimeout);
    expect(steps.entries).toEqual([]);
  });

  it("still records steps normally while the guard is live", async () => {
    const steps = new Steps(createCancelGuard());
    await expect(steps.do("healthy step", async () => "ok")).resolves.toBe("ok");
    expect(steps.entries).toEqual([{ name: "healthy step", ok: true, detail: "ok" }]);
  });

  it("falls back to a default budget larger than the per-evaluation bound", () => {
    expect(DEFAULT_SCENARIO_BUDGET_MS).toBeGreaterThan(DEFAULT_EVAL_TIMEOUT_MS);
  });
});

describe("bounded cleanup steps", () => {
  it("runs every step and collects one problem per failed step", async () => {
    const calls = [];
    const problems = await boundedSteps([
      ["first ok", () => calls.push("first")],
      [
        "second throws",
        async () => {
          calls.push("second");
          throw new Error("boom");
        },
      ],
      ["third hangs", () => { calls.push("third"); return new Promise(() => {}); }],
      ["fourth ok", () => calls.push("fourth")],
    ], 15);
    expect(calls).toEqual(["first", "second", "third", "fourth"]);
    expect(problems).toEqual([
      "second throws: boom",
      'third hangs: cleanup step "third hangs" timed out after 15ms',
    ]);
  });

  it("returns no problems when every step succeeds", async () => {
    await expect(boundedSteps([["only", () => "ok"]], 100)).resolves.toEqual([]);
  });

  it("keeps the cleanup bound at least as generous as the evaluation bound", () => {
    expect(DEFAULT_CLEANUP_STEP_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_EVAL_TIMEOUT_MS);
  });
});
