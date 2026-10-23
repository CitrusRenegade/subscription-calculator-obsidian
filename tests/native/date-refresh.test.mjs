import { afterEach, describe, expect, it, vi } from "vitest";
import { Steps, scenarioStatusOf } from "./lib/steps.mjs";
import { exitCodeFor, overallVerdict } from "./lib/report.mjs";

vi.mock("./lib/probes.mjs", async (importOriginal) => ({
  ...await importOriginal(),
  readVaultData: async () => ({ hash: "fixture-hash", data: {} }),
}));

const { scenario } = await import("./scenarios/s5-date-refresh.mjs");

afterEach(() => vi.useRealTimers());

function scenarioAtBaseline(textContent, {
  alternateVisible = true,
  alternateActivatable = true,
  pageEvaluate,
} = {}) {
  const header = { isVisible: async () => true, click: async () => undefined };
  const alternate = {
    first() { return this; },
    isVisible: async () => alternateVisible,
    locator: () => header,
    evaluate: async () => alternateActivatable,
  };
  const page = {
    locator: (selector) => selector.includes("workspace-leaf-content")
      ? alternate
      : { click: async () => undefined },
    evaluate: pageEvaluate ?? (async () => true),
  };
  const countdown = { waitFor: async () => undefined, textContent };
  const addSubscription = vi.fn(async () => undefined);
  const fixtures = {
    ensureViewOpen: async () => undefined,
    addSubscription,
    cardLocator: () => ({ locator: () => countdown }),
  };
  const steps = new Steps();
  const ctx = {
    page,
    config: {},
    run: { id: "date-refresh-regression" },
    fixtures,
    gate: { install: async () => undefined },
  };
  return {
    run: scenario.run(ctx, steps).then(() => null, (error) => error),
    steps,
    fixtures,
    addSubscription,
  };
}

describe("S5 date-dependent countdown observations", () => {
  it("blocks when midnight passes during the real scenario baseline text read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 22, 23, 59, 59));
    let beginRead;
    let resolveText;
    const readStarted = new Promise((resolve) => { beginRead = resolve; });
    const deferredText = new Promise((resolve) => { resolveText = resolve; });
    const { run, steps } = scenarioAtBaseline(() => {
      beginRead();
      return deferredText;
    });

    await readStarted;
    vi.setSystemTime(new Date(2026, 9, 23, 0, 0, 1));
    resolveText("tomorrow");
    const error = await run;
    expect(error.message).toContain("local date changed while observing the countdown");
    const status = scenarioStatusOf(error);
    expect(steps.entries.at(-1).ok).toBe(false);
    expect(status).toBe("Blocked");
    expect(exitCodeFor(overallVerdict([{ status }], { complete: true }))).toBe(2);
  });

  it("keeps a wrong baseline countdown Failed when the host date is stable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 22, 23, 59, 59));
    const { run } = scenarioAtBaseline(async () => "today");
    const error = await run;
    const status = scenarioStatusOf(error);
    expect(error.message).toContain('got "today"');
    expect(status).toBe("Failed");
    expect(exitCodeFor(overallVerdict([{ status }], { complete: true }))).toBe(1);
  });
});

describe("S5 initial leaf switch status routing", () => {
  it("reports Blocked with exit 2 when no distinct alternate leaf exists, before creating fixtures", async () => {
    const { run, addSubscription } = scenarioAtBaseline(async () => "tomorrow", { alternateVisible: false });
    const error = await run;
    expect(error.message).toContain("no distinct visible main-area leaf");
    const status = scenarioStatusOf(error);
    expect(status).toBe("Blocked");
    expect(exitCodeFor(overallVerdict([{ status }], { complete: true }))).toBe(2);
    expect(addSubscription).not.toHaveBeenCalled();
  });

  it("reports Blocked with exit 2 when the alternate leaf cannot be activated", async () => {
    const { run, addSubscription } = scenarioAtBaseline(async () => "tomorrow", { alternateActivatable: false });
    const error = await run;
    expect(error.message).toContain("could not be activated");
    const status = scenarioStatusOf(error);
    expect(status).toBe("Blocked");
    expect(exitCodeFor(overallVerdict([{ status }], { complete: true }))).toBe(2);
    expect(addSubscription).not.toHaveBeenCalled();
  });

  it("reports Failed with exit 1 when the ribbon return does not reactivate the view, before creating fixtures", async () => {
    const { run, addSubscription } = scenarioAtBaseline(async () => "tomorrow", { pageEvaluate: async () => false });
    const error = await run;
    expect(error.message).toContain("return did not reactivate the subscriptions view leaf");
    const status = scenarioStatusOf(error);
    expect(status).toBe("Failed");
    expect(exitCodeFor(overallVerdict([{ status }], { complete: true }))).toBe(1);
    expect(addSubscription).not.toHaveBeenCalled();
  });
});
