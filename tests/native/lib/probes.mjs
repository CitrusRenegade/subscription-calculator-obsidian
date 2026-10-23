// Read-only observation helpers: renderer readiness, DOM state, vault persistence
// and artifact identity. evaluate() is used for preparation/state inspection only;
// tested user actions go through Playwright locators and keyboard in scenarios.
//
// All page probes are real callback functions (this Playwright build does not
// auto-invoke string expressions with arguments). The observed `app` warnings are
// inherent to test probes and documented in tests/README.md.
import { createHash } from "node:crypto";
import { appendFile, readFile, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { bounded, DEFAULT_EVAL_TIMEOUT_MS } from "./limits.mjs";

export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Two distinct animation frames prove the renderer is painting (not frozen/hidden). */
const readinessProbe = () =>
  new Promise((resolve) => {
    if (document.visibilityState !== "visible") {
      resolve({ visible: false, rafAlive: false });
      return;
    }
    const start = performance.now();
    let first = null;
    requestAnimationFrame(function frame(value) {
      if (first === null) {
        first = value;
        requestAnimationFrame(frame);
        return;
      }
      resolve({ visible: true, rafAlive: value !== first, elapsedMs: Math.round(performance.now() - start) });
    });
    setTimeout(() => resolve({ visible: true, rafAlive: false, elapsedMs: Math.round(performance.now() - start) }), 1500);
  });

export async function readReadiness(page) {
  return bounded(page.evaluate(readinessProbe), DEFAULT_EVAL_TIMEOUT_MS, "renderer readiness probe");
}

/** Renderer and workspace state used by scenario preconditions. */
const rendererState = () => ({
  visibility: document.visibilityState,
  hasFocus: document.hasFocus(),
  activeElement: document.activeElement
    ? {
        tag: document.activeElement.tagName,
        ariaLabel: document.activeElement.getAttribute("aria-label"),
        modal: !!document.activeElement.closest(".modal"),
      }
    : null,
  view: (() => {
    const leaf = app.workspace.getLeavesOfType("subscription-calculator-view")[0];
    const el = leaf?.view?.contentEl;
    return { open: !!el?.isConnected };
  })(),
});

export async function readRendererState(page) {
  return bounded(page.evaluate(rendererState), DEFAULT_EVAL_TIMEOUT_MS, "renderer state probe");
}

export async function waitForRenders(page, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const readiness = await readReadiness(page);
    if (readiness.visible && readiness.rafAlive) return readiness;
    if (Date.now() > deadline) return readiness;
    await sleep(150);
  }
}

// --- Vault persistence observation (external, read-only) ---

export function vaultDataJsonPath(config) {
  return path.join(config.vaultPath, ".obsidian", "plugins", config.pluginId, "data.json");
}

// Issue-43 capture instrumentation (approved root-cause plan step 1): parse
// failures are logged with bounded evidence — length, partial hash, mtime, error
// class and a short prefix/suffix only — without changing read semantics. The
// log lives outside the repository and records nothing when reads stay valid.
const readFailureLogPath =
  process.env.SMOKE_NATIVE_READ_LOG ??
  path.join(process.env.TEMP ?? process.env.TMP ?? ".", "subcalc-43-readlog.jsonl");
let readFailureSequence = 0;

async function logReadFailure(config, label, raw, hash, error) {
  const entry = {
    seq: ++readFailureSequence,
    label,
    at: new Date().toISOString(),
    len: raw.length,
    partialHash: hash.slice(0, 16),
    errorClass: error instanceof SyntaxError ? "SyntaxError" : (error?.name ?? "Error"),
    message: error?.message ?? String(error),
    head: raw.slice(0, 60),
    tail: raw.slice(-60),
  };
  try {
    entry.mtime = (await stat(vaultDataJsonPath(config))).mtime.toISOString();
  } catch {
    // Evidence-only; never mask the original parse error.
  }
  await appendFile(readFailureLogPath, `${JSON.stringify(entry)}\n`).catch(() => {});
}

export async function readVaultData(config, label = "unlabeled") {
  const raw = await readFile(vaultDataJsonPath(config), "utf8");
  const hash = sha256(raw);
  try {
    return { raw, hash, data: JSON.parse(raw) };
  } catch (error) {
    await logReadFailure(config, label, raw, hash, error);
    throw error;
  }
}

export async function dataJsonMtime(config) {
  return (await stat(vaultDataJsonPath(config))).mtimeMs;
}

/** Bounded poll until the persisted file reflects `predicate`, else throw. */
export async function waitForVaultData(config, predicate, timeoutMs = 8000, describe = "expected data") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const last = await readVaultData(config, `waitForVaultData:${describe}`);
    if (predicate(last.data)) return last;
    if (Date.now() > deadline) {
      throw new Error(`persisted data.json did not show ${describe} within ${timeoutMs}ms`);
    }
    await sleep(150);
  }
}

/**
 * Bounded wait for a known UI save's persistence. A read overlapping the host's
 * truncate-then-write can observe an empty/partial file (SyntaxError); within
 * this wait that is a transient unreadable observation to resample, not a
 * failure. Everything else stays strict: non-SyntaxError read errors throw
 * immediately, an unmet predicate or a stable malformed file fails with the
 * last read evidence, and success still requires a complete parseable snapshot
 * with the expected value.
 */
export async function waitForKnownSaveData(config, predicate, timeoutMs = 8000, describe = "expected data", label = describe) {
  const deadline = Date.now() + timeoutMs;
  let lastParseFailure = null;
  let lastReadError = null;
  for (;;) {
    let last;
    try {
      last = await readVaultData(config, `known-save:${label}`);
    } catch (error) {
      if (error instanceof SyntaxError) {
        lastParseFailure = error;
      } else {
        lastReadError = error;
        throw error;
      }
    }
    if (last && predicate(last.data)) return last;
    if (Date.now() > deadline) break;
    await sleep(150);
  }
  if (lastParseFailure) {
    throw new Error(
      `persisted data.json stayed unreadable (${lastParseFailure.message}) while waiting for ${describe} within ${timeoutMs}ms`
    );
  }
  throw new Error(`persisted data.json did not show ${describe} within ${timeoutMs}ms`);
}

/**
 * Bounded wait until data.json stops changing: several consecutive equal hashes.
 * Used after fixture setup that fires unobserved background work (icon commits),
 * so later steps can attribute every write they see to their own actions.
 */
export async function waitForDataQuiet(
  config,
  { quietReads = 3, intervalMs = 800, timeoutMs = 30000 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let stable = await readVaultData(config);
  let quiet = 0;
  while (quiet < quietReads && Date.now() < deadline) {
    await sleep(intervalMs);
    const next = await readVaultData(config);
    if (next.hash === stable.hash) quiet += 1;
    else {
      quiet = 0;
      stable = next;
    }
  }
  return { settled: quiet >= quietReads, last: stable };
}

// --- Artifact identity ---

export async function readArtifact(config) {
  const pluginDir = path.join(config.vaultPath, ".obsidian", "plugins", config.pluginId);
  const names = ["main.js", "manifest.json", "styles.css"];
  const installed = {};
  for (const name of names) {
    try {
      installed[name] = sha256(await readFile(path.join(pluginDir, name)));
    } catch {
      installed[name] = null;
    }
  }
  const repo = {};
  for (const name of names) {
    try {
      repo[name] = sha256(await readFile(path.join(config.repoRoot, name)));
    } catch {
      repo[name] = null;
    }
  }
  const vaultManifest = JSON.parse(await readFile(path.join(pluginDir, "manifest.json"), "utf8"));
  const allHashesAvailable = names.every((name) => installed[name] !== null && repo[name] !== null);
  return {
    pluginDir,
    installed,
    repo,
    matchesRepoBuild: allHashesAvailable ? names.every((name) => installed[name] === repo[name]) : null,
    vaultManifest,
  };
}

export async function readGitRevision(repoRoot) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" });
  return {
    revision: head.status === 0 ? head.stdout.trim() : null,
    dirtyFiles: status.status === 0 ? status.stdout.trim().split("\n").filter(Boolean).length : null,
  };
}

// --- Native window state and placement ---

// The renderer's electron bridge (`require('electron').remote`) is the only documented
// way to obtain the verified page's native HWND and focus state from inside Obsidian,
// as prescribed by the installed devkit live guide. The bridge exists only in the page
// runtime, so this one probe stays an explicitly self-invoked source string; the
// 4/8-byte HWND buffer is decoded little-endian per that guide.
const WINDOW_STATE_SOURCE = `(() => {
    const remote = require('electron').remote;
    const win = remote.getCurrentWindow();
    const buffer = win.getNativeWindowHandle();
    let value = 0n;
    for (let i = buffer.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(buffer[i]);
    return {
      handle: value.toString(),
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      focused: win.isFocused(),
    };
  })()`;

export async function getNativeWindowHandle(page) {
  return bounded(page.evaluate(WINDOW_STATE_SOURCE), DEFAULT_EVAL_TIMEOUT_MS, "native window handle probe");
}

/** Native window truth used by preconditions; never activates the window. */
export async function readNativeWindowState(page) {
  return bounded(page.evaluate(WINDOW_STATE_SOURCE), DEFAULT_EVAL_TIMEOUT_MS, "native window state probe");
}

// The renderer's module registry (`require('obsidian')`) is the supported way to
// read the exported `apiVersion` inside Obsidian; like the electron bridge it only
// exists in the page runtime, so this one probe stays an explicitly self-invoked
// source string. Returns null when the module API is unavailable.
const API_VERSION_SOURCE = `(() => {
    try {
      const version = require('obsidian').apiVersion;
      return typeof version === 'string' ? version : null;
    } catch (error) {
      return null;
    }
  })()`;

export async function readObsidianApiVersion(page) {
  return bounded(page.evaluate(API_VERSION_SOURCE), DEFAULT_EVAL_TIMEOUT_MS, "Obsidian API version probe");
}

/**
 * Place the test window on the configured secondary display without activation.
 * Uses the installed devkit helper; fails honestly when pwsh or the display is
 * unavailable instead of falling back to another display.
 */
export async function placeTestWindow(page, config, helperPath) {
  const { handle } = await getNativeWindowHandle(page);
  const result = spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-File",
      helperPath,
      "-WindowHandle",
      handle,
      "-DisplayDeviceName",
      config.displayDeviceName,
      "-WidthFraction",
      String(config.widthFraction),
      "-HeightFraction",
      String(config.heightFraction),
    ],
    { encoding: "utf8", timeout: 30000 }
  );
  if (result.status !== 0) {
    throw new Error(`window placement failed: ${result.stderr.trim() || `pwsh exit ${result.status}`}`);
  }
  return { handle, native: result.stdout };
}
