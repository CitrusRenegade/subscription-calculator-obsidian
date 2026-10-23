#!/usr/bin/env node
// Opt-in native smoke suite for the Subscription Calculator plugin.
// Runs the bounded desktop scenarios against the configured test vault through the
// devkit live-guide flow: CDP attach, exact vault/plugin validation, native window
// placement on the configured secondary display, real locator/keyboard interactions.
// Entirely separate from `npm run check`; never builds or rewrites the artifact.
//
// Every scenario run races a whole-scenario budget and every page evaluation is
// individually bounded: Playwright's setDefaultTimeout does not apply to evaluate(),
// so a hung renderer aborts the scenario with ScenarioTimeout while cleanup still
// runs, each step on its own bound. A timed-out page call never proves the page did
// not apply it, so cleanup attempts restores regardless and the run reports
// INCOMPLETE whenever cleanup could not be confirmed.
//
// Exit codes: 0 success · 1 failure (>=1 Failed) · 2 incomplete (Blocked/cleanup) · 3 harness error.
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, resolveConfig, parseArgs } from "./lib/config.mjs";
import { connectSmoke, loadPlaywright } from "./lib/connect.mjs";
import { SaveGate, restoreRealDate } from "./lib/inject.mjs";
import { Fixtures } from "./lib/fixtures.mjs";
import { getReadinessProblems } from "./lib/readiness.mjs";
import { ScenarioBlocked, ScenarioTimeout, requirePrecondition, scenarioStatusOf, Steps } from "./lib/steps.mjs";
import {
  bounded,
  boundedSteps,
  createCancelGuard,
  DEFAULT_CLEANUP_STEP_TIMEOUT_MS,
  DEFAULT_SCENARIO_BUDGET_MS,
  RawEffectLedger,
  runWithBudget,
} from "./lib/limits.mjs";
import {
  getNativeWindowHandle,
  placeTestWindow,
  readArtifact,
  readGitRevision,
  readObsidianApiVersion,
  readVaultData,
  waitForRenders,
} from "./lib/probes.mjs";
import { exitCodeFor, formatReport, overallVerdict } from "./lib/report.mjs";
import { scenario as s1 } from "./scenarios/s1-icon-drafts.mjs";
import { scenario as s2 } from "./scenarios/s2-sibling-price-draft.mjs";
import { scenario as s3 } from "./scenarios/s3-currency-save-focus.mjs";
import { scenario as s4 } from "./scenarios/s4-reload-persistence.mjs";
import { scenario as s5 } from "./scenarios/s5-date-refresh.mjs";
import { scenario as s6 } from "./scenarios/s6-summary-geometry.mjs";
import { scenario as s7 } from "./scenarios/s7-form-busy.mjs";
import { demoBlocked, demoFailure } from "./scenarios/demo.mjs";

const proc = globalThis.process;
const ALL_SCENARIOS = [s1, s2, s3, s4, s5, s6, s7];

const out = (message) => proc.stdout.write(`${message}\n`);
const err = (message) => proc.stderr.write(`${message}\n`);
const localDateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Discover the Claude-cache devkit helper; other installs pass --placement-helper. */
async function resolvePlacementHelper(flag) {
  if (flag) return flag;
  const cacheRoot = path.join(os.homedir(), ".claude", "plugins", "cache", "zzz-awesome-agents", "obsidian-plugin-devkit");
  try {
    const versions = (await readdir(cacheRoot)).sort().reverse();
    for (const version of versions) {
      const scriptsDir = path.join(cacheRoot, version, "skills", "obsidian-workflow-core", "scripts");
      const names = await readdir(scriptsDir).catch(() => []);
      if (names.includes("set-test-window.ps1")) return path.join(scriptsDir, "set-test-window.ps1");
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Cleanup-grade: close plugin dialogs a failed scenario may have left open.
 * `signal` fences the loop at every async/action boundary once its cleanup budget
 * has expired; an already dispatched click cannot be cancelled, but nothing new
 * is dispatched after the abort.
 */
export async function closeLeftoverDialogs(page, { signal } = {}) {
  const fenced = () => {
    if (signal?.aborted) throw new Error("leftover dialog cleanup was aborted after its cleanup budget expired");
  };
  fenced();
  if (page.isClosed()) return true;
  for (let i = 0; i < 5; i++) {
    fenced();
    const modal = page.locator(".modal .subscription-calculator-modal");
    if (!(await modal.isVisible())) return true;
    fenced();
    const confirm = page.locator(".subscription-calculator-discard-actions");
    if (await confirm.isVisible()) {
      const discard = confirm.getByRole("button", { name: /^Discard changes$/ }).first();
      const cancel = confirm.getByRole("button", { name: /^(Cancel|Keep editing)$/ }).first();
      if (await discard.isVisible().catch(() => false)) {
        fenced();
        await discard.click().catch(() => undefined);
      } else if (await cancel.isVisible().catch(() => false)) {
        fenced();
        await cancel.click().catch(() => undefined);
      } else {
        fenced();
        await page.keyboard.press("Escape").catch(() => undefined);
      }
    } else {
      fenced();
      await page.keyboard.press("Escape").catch(() => undefined);
    }
    await sleep(350);
  }
  fenced();
  if (page.isClosed()) return true;
  return !(await page.locator(".modal .subscription-calculator-modal").isVisible());
}

export function blockedSectionsAfterCleanupFailure(remaining, previousId) {
  return remaining.map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    status: "Blocked",
    reason: `not started: cleanup of the previous scenario (${previousId}) could not be confirmed`,
    steps: [],
    evidence: [],
    cleanup: null,
  }));
}

/**
 * One dialog-cleanup pass whose original loop is retained in the effect ledger.
 * The pass is raced against timeoutMs; on expiry its loop is fenced and its
 * settlement is awaited before the caller may let any other UI owner act on the
 * same dialogs. Returns true only when the pass settled and confirmed that no
 * plugin dialog remains; every other outcome reports a problem.
 */
export async function gatedDialogCleanup(page, label, { effects, problems, timeoutMs = DEFAULT_CLEANUP_STEP_TIMEOUT_MS }) {
  const abort = new AbortController();
  const operation = closeLeftoverDialogs(page, { signal: abort.signal }).then(
    (closed) => closed,
    (error) => {
      problems.push(`${label} could not be confirmed: ${error.message}`);
      return null;
    }
  );
  const entry = effects.track(operation, label);
  let confirmed;
  try {
    confirmed = await effects.wait(entry, timeoutMs, label);
  } catch (error) {
    // The bound expired, not the loop. Fence it and settle the retained original
    // promise before any other cleanup owner may act.
    abort.abort();
    problems.push(`${label} could not be confirmed: ${error.message}`);
    try {
      confirmed = await bounded(entry.promise, timeoutMs, `${label} settlement`);
    } catch (settleError) {
      problems.push(`${label} settlement could not be confirmed: ${settleError.message}`);
      return false;
    }
  }
  if (confirmed !== true) {
    problems.push(
      confirmed === false
        ? `a plugin dialog stayed open (${label})`
        : `${label} left dialog closure unconfirmed`
    );
    return false;
  }
  return true;
}

/** Fixture/settings intents whose registered restoration could not run. */
export function pendingFixtureIntentProblems(fixtures) {
  const problems = [];
  for (const subscription of fixtures.createdSubscriptions) {
    problems.push(`registered fixture subscription "${subscription.name}" was not removed; remove it through the UI`);
  }
  for (const currency of fixtures.createdCurrencies) {
    problems.push(`registered fixture custom currency "${currency.label}" was not removed; remove it through the UI`);
  }
  for (const change of fixtures.settingChanges) {
    problems.push(`setting ${change.name} may still be ${change.to}; restore ${change.key} to ${change.from}`);
  }
  if (fixtures.settingsPage && !fixtures.settingsPage.isClosed()) {
    problems.push("the settings window opened by this run is still open");
  }
  if (fixtures.viewWasOpen === false) {
    problems.push("the subscriptions view opened by this run is still open");
  }
  return problems;
}

/**
 * Dialog/window cleanup and gated fixture restoration for one finished scenario.
 * Restoration UI starts only after the dialog passes settle with a confirmed safe
 * state; otherwise registered intents are reported, restoration is skipped, and
 * the returned cleanup stays incomplete so later scenarios are blocked. Only the
 * suite-owned settings page is cleaned or closed: a discovered pre-existing
 * popout is never adopted (ownership baseline).
 */
export async function settleDialogsAndRestore({
  page,
  fixtures,
  effects,
  baseline,
  problems,
  timeoutMs = DEFAULT_CLEANUP_STEP_TIMEOUT_MS,
}) {
  const observed = baseline ?? { inspectable: false };
  let dialogStateConfirmed = observed.inspectable === true;
  if (!dialogStateConfirmed) {
    problems.push("pre-scenario dialog/window state was not inspectable; dialog cleanup and fixture restoration skipped");
  } else if (observed.mainPluginModal === true) {
    problems.push("a plugin dialog existed on the main page before the scenario; it was left untouched");
    dialogStateConfirmed = false;
  } else {
    dialogStateConfirmed = await gatedDialogCleanup(page, "main page dialog cleanup", { effects, problems, timeoutMs });
    const settingsPage = fixtures.settingsPage;
    if (dialogStateConfirmed && settingsPage && !settingsPage.isClosed()) {
      dialogStateConfirmed = await gatedDialogCleanup(settingsPage, "settings popout dialog cleanup", { effects, problems, timeoutMs });
    }
  }
  if (!dialogStateConfirmed) {
    problems.push(...pendingFixtureIntentProblems(fixtures));
    return { cleanup: { complete: false } };
  }
  return { cleanup: await fixtures.restore().catch((error) => ({ complete: false, problems: [error.message] })) };
}

/** Obsidian version from the CDP /json/version user agent (no navigator probes). */
async function obsidianVersionFromCdp(endpoint) {
  try {
    const info = await (await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(6000) })).json();
    return info["User-Agent"]?.match(/obsidian[/]([\d.]+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function main() {
  const flags = parseArgs(proc.argv.slice(2));
  if (flags.list) {
    for (const scenario of ALL_SCENARIOS) out(scenario.id);
    out("demo-injected-failure\ndemo-unmet-focus");
    return;
  }
  let config;
  try { config = resolveConfig(flags); }
  catch (error) {
    err(error.message);
    proc.exitCode = 3;
    return;
  }
  config.repoRoot = REPO_ROOT;
  const runId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const reportDir = path.join(config.reportRoot, runId);
  const evidenceDir = path.join(reportDir, "evidence");
  await mkdir(evidenceDir, { recursive: true });

  const selectedIds = flags.scenario ? String(flags.scenario).split(",") : ALL_SCENARIOS.map((scenario) => scenario.id);
  const selected = ALL_SCENARIOS.filter((scenario) => selectedIds.includes(scenario.id));
  const missing = selectedIds.filter((id) => !selected.some((scenario) => scenario.id === id));
  if (missing.length) {
    err(`Unknown scenario(s): ${missing.join(", ")}. Use --list for available ids.`);
    proc.exitCode = 3;
    return;
  }
  if (flags.demoFailure) selected.push(demoFailure);
  if (flags.demoBlocked) selected.push(demoBlocked);

  const run = {
    id: runId,
    config,
    versions: {},
    revision: { revision: null, dirtyFiles: null },
    artifact: { installed: {}, matchesRepoBuild: null },
    window: { line: "not placed (--skipPlace)" },
    readiness: { line: "not checked" },
    cleanup: null,
    notes: [],
  };
  const sections = [];
  let disconnect = null;
  let disconnectStatus = null;
  let forceExitAfterReport = false;
  let page = null;
  let harnessError = null;

  try {
    const connection = await connectSmoke({
      endpoint: config.cdpEndpoint,
      vaultPath: config.vaultPath,
      pluginId: config.pluginId,
      playwrightModule: loadPlaywright(REPO_ROOT),
    });
    page = connection.page;
    disconnect = connection.disconnect;
    page.setDefaultTimeout(6000);

    const artifact = await readArtifact(config);
    run.artifact = artifact;
    run.versions = {
      app: await obsidianVersionFromCdp(config.cdpEndpoint),
      api: await readObsidianApiVersion(page),
      plugin: artifact.vaultManifest.version,
    };
    run.revision = await readGitRevision(REPO_ROOT);

    if (artifact.matchesRepoBuild === false) {
      run.notes.push(
        "Vault install does not byte-match the repository build; results describe the vault artifact recorded above."
      );
    }

    let placementEstablished = false;
    if (config.placeWindow) {
      const helper = await resolvePlacementHelper(flags.placementHelper);
      if (!helper) {
        run.window.line = "BLOCKED: devkit placement helper not found (set --placement-helper)";
        run.notes.push("Window placement unavailable; scenarios report Blocked when preconditions are not met.");
      } else {
        try {
          const placed = await placeTestWindow(page, config, helper);
          const native = await getNativeWindowHandle(page);
          placementEstablished = true;
          run.window.line =
            `DISPLAY placement ok (handle ${placed.handle}); native helper verified edges and foreground; ` +
            `native state visible=${native.visible}, minimized=${native.minimized}, focused=${native.focused}`;
        } catch (error) {
          run.window.line = `BLOCKED: ${error.message}`;
          run.notes.push("Window placement failed; scenarios report Blocked when preconditions are not met.");
        }
      }
    }

    let readiness;
    try {
      readiness = await waitForRenders(page);
    } catch (error) {
      readiness = { visible: false, rafAlive: false, error: error.message };
    }
    run.readiness.line = readiness.visible && readiness.rafAlive
      ? "visible and painting (two distinct animation frames)"
      : `NOT READY: visibility=${readiness.visible}, rafAlive=${readiness.rafAlive}${readiness.error ? ` (${readiness.error})` : ""}`;

    for (const [index, scenario] of selected.entries()) {
      out(`[smoke] ${scenario.id}: start`);
      const cancel = createCancelGuard();
      const effects = new RawEffectLedger();
      const fixtures = new Fixtures(page, config, cancel, effects);
      const gate = new SaveGate(page, (message) => run.notes.push(`[gate] ${message}`), { effects });
      const steps = new Steps(cancel);
      const section = {
        id: scenario.id,
        title: scenario.title,
        status: "Passed",
        reason: null,
        steps: steps.entries,
        evidence: [],
        cleanup: null,
      };
      sections.push(section);
      const ctx = {
        page,
        config,
        run,
        gate,
        fixtures,
        effects,
        ownershipBaseline: null,
        dateInjectionUsed: false,
        localDateAtStart: scenario.id === "s5-date-refresh" ? localDateKey(new Date()) : null,
        evidence: [],
        cancel,
        pageCleanup: [],
        screenshot: async (name, targetPage = page) => {
          if (cancel.cancelled) throw new ScenarioTimeout("scenario aborted; evidence screenshot skipped");
          if (!targetPage || targetPage.isClosed()) throw new Error("evidence screenshot target is closed");
          if (targetPage !== page && (await fixtures.findOwnedSettingsPopout()) !== targetPage) {
            throw new Error("evidence screenshot target is not this vault's owned settings popout");
          }
          if (cancel.cancelled) throw new ScenarioTimeout("scenario aborted; evidence screenshot skipped");
          const file = `${name}.png`;
          const target = path.join(evidenceDir, file);
          await bounded(targetPage.screenshot({ path: target }), DEFAULT_CLEANUP_STEP_TIMEOUT_MS, `screenshot ${name}`);
          if (cancel.cancelled) throw new ScenarioTimeout("scenario aborted; evidence screenshot not recorded");
          const relative = path.join("evidence", file);
          ctx.evidence.push(relative);
          return relative;
        },
      };
      let scenarioSettlement = Promise.resolve({ settled: true });
      try {
        // Ownership baseline before readiness preconditions and any scenario step:
        // observed state is pre-existing and is never adopted, cleaned, or closed.
        try {
          ctx.ownershipBaseline = await fixtures.recordOwnershipBaseline();
        } catch (error) {
          ctx.ownershipBaseline = { inspectable: false, mainPluginModal: null, settingsPopout: null };
          throw new ScenarioBlocked(`pre-scenario dialog/window baseline could not be recorded: ${error.message}`);
        }
        if (!ctx.ownershipBaseline.inspectable) {
          throw new ScenarioBlocked("pre-scenario dialog/window state could not be inspected");
        }
        if (ctx.ownershipBaseline.mainPluginModal === true) {
          throw new ScenarioBlocked("a plugin dialog was already open on the main page before this scenario; it was left untouched");
        }
        // Preconditions gate every renderer scenario before its first step.
        // Native foreground is diagnostic only; scenario assertions verify the
        // specific DOM input focus they need. Nothing is activated to force focus.
        const { native, readinessNow } = await requirePrecondition(
          "native window or renderer readiness",
          async () => ({ native: await getNativeWindowHandle(page), readinessNow: await waitForRenders(page) })
        );
        const problems = getReadinessProblems({
          native,
          renderer: readinessNow,
          placement: { requested: config.placeWindow, established: placementEstablished },
        });
        if (problems.length) {
          throw new ScenarioBlocked(`environment preconditions unmet: ${problems.join("; ")}`);
        }
        section.preconditions =
          `native visible=${native.visible}, minimized=${native.minimized}, focused=${native.focused} (diagnostic); renderer painting`;
        const budgetMs = config.scenarioBudgetMs ?? scenario.budgetMs ?? DEFAULT_SCENARIO_BUDGET_MS;
        const scenarioRun = Promise.resolve().then(() => scenario.run(ctx, steps));
        const budget = runWithBudget(scenarioRun, budgetMs, scenario.id, cancel);
        scenarioSettlement = budget.settlement;
        const { result } = budget;
        await result;
        section.evidence = [...ctx.evidence];
      } catch (error) {
        section.status = scenarioStatusOf(error);
        section.reason = error.message;
        section.evidence = [...ctx.evidence];
      } finally {
        // The scenario either settled or was abandoned by its budget; the cancelled
        // guard blocks future fixture actions. A dispatched UI action cannot be
        // cancelled, so wait for the scenario promise before cleanup and report any
        // operation that remains in flight as unconfirmed.
        const problems = [];
        try {
          await bounded(scenarioSettlement, DEFAULT_CLEANUP_STEP_TIMEOUT_MS, "scenario execution settlement");
        } catch (error) {
          problems.push(`scenario execution remains in flight; late UI effects cannot be ruled out: ${error.message}`);
        }
        const lateScenarioEffects = await effects.waitForSettlement(DEFAULT_CLEANUP_STEP_TIMEOUT_MS, "scenario raw UI effects");
        const scenarioEffectsUnresolved = lateScenarioEffects.length > 0;
        if (scenarioEffectsUnresolved) {
          problems.push(`scenario raw UI effects remain in flight; cleanup cannot be confirmed: ${lateScenarioEffects.join(", ")}`);
        }
        // Each gate step keeps its own bound and runs even when an earlier step
        // failed: a hung page must never skip the uninstall that removes the gate.
        problems.push(
          ...await boundedSteps([
            ["save gate: set mode to pass", () => gate.setMode("pass")],
            ["save gate: release held saves", () => gate.releaseAll()],
            ["save gate: wait for save settlement", () => gate.awaitSettlement()],
            ["save gate: uninstall", () => gate.uninstall()],
          ])
        );
        if (ctx.dateInjectionUsed) {
          const restore = await restoreRealDate(page, effects);
          if (!restore.ok) {
            problems.push(`Date injection restore failed: ${restore.error}`);
          }
          ctx.dateInjectionUsed = false;
        }
        for (const cleanup of ctx.pageCleanup.splice(0)) {
          problems.push(...await boundedSteps([[cleanup.name, () => effects.run(cleanup.run, cleanup.name, DEFAULT_CLEANUP_STEP_TIMEOUT_MS)]]));
        }
        // Dialog cleanup and fixture restoration behind a confirmed-safe gate: a
        // timed-out dialog pass is fenced and settled before any other UI owner
        // (fixture restoration) may act on the same dialogs.
        const settled = await settleDialogsAndRestore({
          page,
          fixtures,
          effects,
          baseline: ctx.ownershipBaseline,
          problems,
        });
        section.cleanup = settled.cleanup;
        const cleanupEffectsUnresolved = await effects.waitForSettlement(DEFAULT_CLEANUP_STEP_TIMEOUT_MS, "cleanup raw UI effects");
        if (cleanupEffectsUnresolved.length) {
          problems.push(`cleanup raw UI effects remain in flight: ${cleanupEffectsUnresolved.join(", ")}`);
        }
        effects.reconcileSettled();
        if (scenarioEffectsUnresolved) {
          problems.push("cleanup followed an unresolved scenario operation; any later effect cannot be reconciled safely");
        }
        if (scenario.id === "s5-date-refresh" && section.status === "Passed" && ctx.localDateAtStart !== localDateKey(new Date())) {
          section.status = "Blocked";
          section.reason = "local date changed during the scenario; countdown result is inconclusive";
        }
        try {
          const residue = await readVaultData(config);
          const straySubs = residue.data.subscriptions.filter((item) => item.name.startsWith("SMOKE ")).length;
          const strayCurrencies = residue.data.customCurrencies.filter((item) => item.label.startsWith("SMOKE")).length;
          if (straySubs || strayCurrencies) {
            problems.push(`fixture residue in vault: ${straySubs} subscription(s), ${strayCurrencies} custom currency/ies`);
          }
        } catch {
          problems.push("could not verify fixture residue in data.json");
        }
        if (problems.length) {
          section.cleanup = {
            complete: (section.cleanup?.complete ?? true) && problems.length === 0,
            problems: [...(section.cleanup?.problems ?? []), ...problems],
          };
        }
        out(`[smoke] ${scenario.id}: ${section.status} (cleanup ${section.cleanup.complete ? "ok" : "incomplete"})`);
      }
      // Unconfirmed cleanup means the page state is not trusted: never start the
      // next scenario on top of it, and report the skipped ones as Blocked.
      if (!section.cleanup.complete) {
        const skipped = selected.slice(index + 1);
        sections.push(...blockedSectionsAfterCleanupFailure(skipped, scenario.id));
        if (skipped.length) {
          run.notes.push(`Scenarios skipped after unconfirmed cleanup: ${skipped.map((item) => item.id).join(", ")}.`);
          out(`[smoke] stopping before ${skipped[0].id}: cleanup of ${scenario.id} could not be confirmed`);
        }
        break;
      }
    }

    const cleanupProblems = sections.flatMap((section) => section.cleanup?.problems ?? []);
    run.cleanup = { complete: cleanupProblems.length === 0, problems: cleanupProblems };
    run.verdict = overallVerdict(sections, run.cleanup);
  } catch (error) {
    harnessError = error;
    run.verdict = "ERROR";
    run.notes.push(`Harness error: ${error.message}`);
    if (error.disconnectStatus) {
      disconnectStatus = error.disconnectStatus;
      run.notes.push(`CDP disconnect: ${disconnectStatus.error ?? "attachment did not close cleanly"}`);
      forceExitAfterReport = disconnectStatus.timedOut;
    }
  } finally {
    if (disconnect) {
      disconnectStatus = await disconnect();
      if (!disconnectStatus.closed) {
        run.notes.push(`CDP disconnect: ${disconnectStatus.error ?? "attachment did not close cleanly"}`);
        if (run.verdict === "SUCCESS") {
          run.verdict = "INCOMPLETE";
          run.cleanup = { complete: false, problems: ["CDP attachment did not close cleanly"] };
        }
        forceExitAfterReport = disconnectStatus.timedOut;
      }
    }
  }

  const report = formatReport(run, sections);
  const reportPath = path.join(reportDir, "report.md");
  await writeFile(reportPath, report, "utf8");

  out("\n=== Native smoke summary ===");
  for (const section of sections) {
    out(`${section.status.padEnd(8)} ${section.id} — ${section.title}`);
  }
  out(`Verdict: ${run.verdict}${harnessError ? ` (harness error: ${harnessError.message})` : ""}`);
  out(`Report: ${reportPath}`);
  const decidedExitCode = harnessError ? 3 : exitCodeFor(run.verdict);
  await finishProcess(proc, decidedExitCode, forceExitAfterReport);
}

export async function finishProcess(processRef, decidedExitCode, forceExitAfterReport) {
  if (forceExitAfterReport) {
    await new Promise((resolve) => processRef.stdout.write("", resolve));
    await new Promise((resolve) => processRef.stderr.write("", resolve));
    processRef.exit(decidedExitCode);
  }
  processRef.exitCode = decidedExitCode;
}

if (proc.argv[1] && path.resolve(proc.argv[1]) === fileURLToPath(import.meta.url)) await main();
