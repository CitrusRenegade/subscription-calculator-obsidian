// Shared hard time bounds for the native smoke suite. Playwright's setDefaultTimeout
// covers locator actions but never page.evaluate(): one hung renderer evaluation would
// otherwise stall the suite forever and skip its own cleanup. Every bound is a race
// whose losing side rejects unconsumed, so each loser is silenced eagerly — a bound
// must never surface as an unhandled rejection or hold the harness process open.
import { ScenarioTimeout } from "./steps.mjs";

// Matches the suite-wide Playwright default timeout for locator actions.
export const DEFAULT_EVAL_TIMEOUT_MS = 6000;
// One cleanup step (gate mode/release/settle/uninstall, page cleanup, dialogs).
export const DEFAULT_CLEANUP_STEP_TIMEOUT_MS = 15000;
// Fallback scenario budget when neither the scenario nor the run config sets one.
export const DEFAULT_SCENARIO_BUDGET_MS = 180000;

// AbortSignal.timeout is used instead of a setTimeout/clearTimeout pair because its
// timer never keeps the Node event loop active, so a losing bound needs no clearing
// once the main promise has won the race.
function timeoutReject(timeoutMs, describeError) {
  const rejected = new Promise((_, reject) => {
    AbortSignal.timeout(timeoutMs).addEventListener("abort", () => reject(describeError()), { once: true });
  });
  rejected.catch(() => undefined); // no unhandled rejection when the main promise wins
  return rejected;
}

/** Race `promise` against a per-call bound that cannot hold the process open. */
export function bounded(promise, timeoutMs = DEFAULT_EVAL_TIMEOUT_MS, description = "page evaluation") {
  return Promise.race([
    promise,
    timeoutReject(timeoutMs, () => new Error(`${description} timed out after ${timeoutMs}ms`)),
  ]);
}

/** Track original operations whose effects can outlive a bounded await. */
export class RawEffectLedger {
  #entries = new Set();

  track(promise, label) {
    const entry = { label, settled: false, timedOut: false };
    entry.promise = Promise.resolve(promise);
    this.#entries.add(entry);
    entry.promise.then(
      () => { entry.settled = true; },
      () => { entry.settled = true; }
    );
    return entry;
  }

  async run(run, label, timeoutMs = DEFAULT_EVAL_TIMEOUT_MS) {
    const entry = this.track(Promise.resolve().then(run), label);
    return this.wait(entry, timeoutMs, label);
  }

  async wait(entry, timeoutMs, description = entry.label) {
    try {
      return await bounded(entry.promise, timeoutMs, description);
    } catch (error) {
      if (/timed out after/.test(error.message)) entry.timedOut = true;
      throw error;
    }
  }

  async waitForSettlement(timeoutMs, description = "raw UI effects") {
    const pending = [...this.#entries].filter((entry) => !entry.settled);
    if (pending.length) {
      try {
        await bounded(Promise.all(pending.map((entry) => entry.promise.then(() => undefined, () => undefined))), timeoutMs, description);
      } catch {
        for (const entry of pending) if (!entry.settled) entry.timedOut = true;
      }
    }
    return [...this.#entries].filter((entry) => !entry.settled).map((entry) => entry.label);
  }

  unresolved() {
    return [...this.#entries].filter((entry) => !entry.settled).map((entry) => entry.label);
  }

  snapshot() {
    return [...this.#entries].map(({ label, settled, timedOut }) => ({ label, settled, timedOut }));
  }

  reconcileSettled() {
    for (const entry of this.#entries) if (entry.settled) this.#entries.delete(entry);
    return this.unresolved();
  }
}

/** Cancellation signal for an aborted scenario's still-running code. */
export function createCancelGuard() {
  const state = { cancelled: false };
  return {
    get cancelled() {
      return state.cancelled;
    },
    cancel() {
      state.cancelled = true;
    },
  };
}

/**
 * Race a scenario run against its whole budget. Promise.race cannot stop the losing
 * scenario code: it keeps executing until its next bounded await settles. The guard
 * is cancelled at expiry so steps and fixtures refuse further mutation, and the
 * abandoned promise gets an eager silencer because nobody will ever await its late
 * rejection.
 */
export function runWithBudget(promise, budgetMs, description, guard = null) {
  promise.catch(() => undefined); // an abandoned run's late rejection must not crash the process
  const settlement = promise.then(
    () => ({ settled: true }),
    (error) => ({ settled: true, error })
  );
  let settled = false;
  // Install this before Promise.race's handler. A winner stays authorized after
  // its nominal budget elapses; only an actual timeout winner aborts the guard.
  promise.then(
    () => { settled = true; },
    () => { settled = true; }
  );
  const rejected = timeoutReject(budgetMs, () => {
    if (!settled) guard?.cancel();
    return new ScenarioTimeout(`${description} exceeded its ${Math.round(budgetMs / 1000)}s scenario budget`);
  });
  return { result: Promise.race([promise, rejected]), settlement };
}

/**
 * Run cleanup steps one by one; each gets its own bound and one step's failure never
 * skips the remaining steps. Returns collected problems instead of throwing, so the
 * caller can report cleanup it could not confirm instead of a false success.
 */
export async function boundedSteps(steps, timeoutMs = DEFAULT_CLEANUP_STEP_TIMEOUT_MS) {
  const problems = [];
  for (const [label, run] of steps) {
    try {
      await bounded(Promise.resolve().then(run), timeoutMs, `cleanup step "${label}"`);
    } catch (error) {
      problems.push(`${label}: ${error.message}`);
    }
  }
  return problems;
}
