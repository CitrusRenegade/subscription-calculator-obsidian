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
import { REPO_ROOT, resolveConfig, parseArgs } from "./lib/config.mjs";
import { connectSmoke, loadPlaywright } from "./lib/connect.mjs";
import { SaveGate, restoreRealDate } from "./lib/inject.mjs";
import { Fixtures } from "./lib/fixtures.mjs";
import { getReadinessProblems } from "./lib/readiness.mjs";
import { ScenarioBlocked, ScenarioTimeout, scenarioStatusOf, Steps } from "./lib/steps.mjs";
import {
  bounded,
  boundedSteps,
  createCancelGuard,
  DEFAULT_CLEANUP_STEP_TIMEOUT_MS,
  DEFAULT_SCENARIO_BUDGET_MS,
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

/** Cleanup-grade: close plugin dialogs a failed scenario may have left open. */
async function closeLeftoverDialogs(page) {
  for (let i = 0; i < 5; i++) {
    const modal = page.locator(".modal .subscription-calculator-modal");
    if (!(await modal.isVisible().catch(() => false))) return true;
    const confirm = page.locator(".subscription-calculator-discard-actions");
    if (await confirm.isVisible().catch(() => false)) {
      const discard = confirm.getByRole("button", { name: /^Discard changes$/ }).first();
      const cancel = confirm.getByRole("button", { name: /^(Cancel|Keep editing)$/ }).first();
      if (await discard.isVisible().catch(() => false)) {
        await discard.click().catch(() => undefined);
      } else if (await cancel.isVisible().catch(() => false)) {
        await cancel.click().catch(() => undefined);
      } else {
        await page.keyboard.press("Escape").catch(() => undefined);
      }
    } else {
      await page.keyboard.press("Escape").catch(() => undefined);
    }
    await sleep(350);
  }
  return !(await page.locator(".modal .subscription-calculator-modal").isVisible().catch(() => false));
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
    revision: {},
    artifact: { installed: {}, matchesRepoBuild: false },
    window: { line: "not placed (--skipPlace)" },
    readiness: { line: "not checked" },
    cleanup: null,
    notes: [],
  };
  const sections = [];
  let disconnect = null;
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

    if (!artifact.matchesRepoBuild) {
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

    const readiness = await waitForRenders(page);
    run.readiness.line = readiness.visible && readiness.rafAlive
      ? "visible and painting (two distinct animation frames)"
      : `NOT READY: visibility=${readiness.visible}, rafAlive=${readiness.rafAlive}`;

    const gate = new SaveGate(page, (message) => run.notes.push(`[gate] ${message}`));
    const fixtures = new Fixtures(page, config);
    const ctx = {
      page,
      config,
      run,
      gate,
      fixtures,
      dateInjectionUsed: false,
      evidence: [],
      /** Per-scenario abort guard; replaced before each scenario starts. */
      cancel: createCancelGuard(),
      /** Registered per-scenario page-state cleanups; always run, success or failure. */
      pageCleanup: [],
      screenshot: async (name) => {
        // An aborted scenario's late screenshot would mutate evidence after the abort.
        if (ctx.cancel.cancelled) throw new ScenarioTimeout("scenario aborted; evidence screenshot skipped");
        const file = `${name}.png`;
        const target = path.join(evidenceDir, file);
        await bounded(page.screenshot({ path: target }), DEFAULT_CLEANUP_STEP_TIMEOUT_MS, `screenshot ${name}`);
        const relative = path.join("evidence", file);
        ctx.evidence.push(relative);
        return relative;
      },
    };

    for (const [index, scenario] of selected.entries()) {
      out(`[smoke] ${scenario.id}: start`);
      const cancel = createCancelGuard();
      ctx.cancel = cancel;
      fixtures.cancel = cancel;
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
      ctx.evidence = [];
      ctx.pageCleanup = [];
      try {
        // Preconditions gate every renderer scenario before its first step.
        // Native foreground is diagnostic only; scenario assertions verify the
        // specific DOM input focus they need. Nothing is activated to force focus.
        const native = await getNativeWindowHandle(page);
        const readinessNow = await waitForRenders(page);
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
        const { result } = runWithBudget(scenario.run(ctx, steps), budgetMs, scenario.id, cancel);
        await result;
        section.evidence = [...ctx.evidence];
      } catch (error) {
        section.status = scenarioStatusOf(error);
        section.reason = error.message;
        section.evidence = [...ctx.evidence];
      } finally {
        // The scenario either settled or was abandoned by its budget; the cancelled
        // guard makes the abandoned code refuse its next step, fixture mutation and
        // screenshot, so its late settle cannot mutate state behind this cleanup.
        const problems = [];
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
          const restore = await restoreRealDate(page);
          if (!restore.ok) {
            problems.push(`Date injection restore failed: ${restore.error}`);
          }
          ctx.dateInjectionUsed = false;
        }
        for (const cleanup of ctx.pageCleanup.splice(0)) {
          problems.push(...await boundedSteps([[cleanup.name, cleanup.run]]));
        }
        try {
          if (!(await bounded(closeLeftoverDialogs(page), DEFAULT_CLEANUP_STEP_TIMEOUT_MS, "leftover dialog cleanup"))) {
            problems.push("a plugin dialog stayed open after the scenario");
          }
        } catch (error) {
          problems.push(`leftover dialog cleanup could not be confirmed: ${error.message}`);
        }
        section.cleanup = await fixtures.restore().catch((error) => ({ complete: false, problems: [error.message] }));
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
        for (const remaining of skipped) {
          sections.push({
            id: remaining.id,
            title: remaining.title,
            status: "Blocked",
            reason: "not started: cleanup of the previous scenario could not be confirmed",
            steps: [],
            evidence: [],
            cleanup: null,
          });
        }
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
  } finally {
    if (disconnect) await disconnect();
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
  proc.exitCode = harnessError ? 3 : exitCodeFor(run.verdict);
}

await main();
