// Visual baselines and mobile emulation against any running Obsidian reachable over CDP: a live
// test window on Windows/macOS or the headless Linux harness. Suite-owned subscriptions only; they,
// the window size, the view and mobile mode are restored afterwards. Visual baselines need a vault
// without other subscriptions (the view shows every subscription); otherwise they are Blocked.
//
// Usage: node tests/native/visual.mjs --cdp-endpoint=http://127.0.0.1:9222 [--vault=NAME]
//          [--only=visual,mobile] [--update-baselines] [--report-dir=DIR]
// Start Obsidian with --remote-debugging-port=9222 to expose CDP. Exit 0 Passed, 1 Failed, 2 Blocked.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const argv = globalThis.process.argv.slice(2);
const proc = globalThis.process;
const flag = (name) => argv.includes(`--${name}`);
const option = (key, fallback) => argv.find((v) => v.startsWith(`--${key}=`))?.slice(key.length + 3) ?? fallback;
const endpoint = option("cdp-endpoint", proc.env.OBSIDIAN_CDP_ENDPOINT);
const vault = option("vault", null);
const only = new Set(option("only", "visual,mobile").split(","));
const reportDir = option("report-dir", join(tmpdir(), `subcalc-visual-${Date.now()}`));
const pluginId = JSON.parse(readFileSync(join(here, "../../manifest.json"), "utf8")).id;
const VIEW = "subscription-calculator-view";
const PREFIX = "SMOKE VISUAL";
const results = [];
const record = (name, status, detail = "") => { results.push({ name, status, detail }); proc.stdout.write(`${status}: ${name}${detail ? ` — ${detail}` : ""}\n`); };
const blocked = (message) => Object.assign(new Error(message), { blocked: true });
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const setWindow = (page, bounds) => page.evaluate((b) => window.require("electron").remote.getCurrentWindow().setBounds(b), bounds);

async function attach() {
  if (!endpoint) throw blocked("pass --cdp-endpoint (start Obsidian with --remote-debugging-port)");
  const browser = await chromium.connectOverCDP(endpoint);
  for (const page of browser.contexts().flatMap((c) => c.pages())) {
    if (!page.url().startsWith("app://")) continue;
    if (!vault || (await page.title()).includes(` - ${vault} - `)) return { browser, page };
  }
  throw blocked(`no Obsidian window${vault ? ` for vault ${vault}` : ""} at ${endpoint}`);
}

// Baselines depend on fonts, scale and the Obsidian build, so they are keyed by platform and version.
async function compareShot(name, locator, key) {
  mkdirSync(reportDir, { recursive: true });
  const actual = join(reportDir, `${name}.png`);
  const baselineDir = join(here, "baselines", key);
  const baseline = join(baselineDir, `${name}.png`);
  await locator.screenshot({ path: actual, animations: "disabled" });
  if (flag("update-baselines") || !existsSync(baseline)) {
    mkdirSync(baselineDir, { recursive: true });
    copyFileSync(actual, baseline);
    return record(`visual ${name}`, "Blocked", `baseline written to baselines/${key}; review it and rerun`);
  }
  const [a, b] = [actual, baseline].map((f) => PNG.sync.read(readFileSync(f)));
  if (a.width !== b.width || a.height !== b.height) return record(`visual ${name}`, "Failed", `size ${a.width}x${a.height}, baseline ${b.width}x${b.height}`);
  const diff = new PNG({ width: a.width, height: a.height });
  const pixels = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
  if (!pixels) return record(`visual ${name}`, "Passed");
  writeFileSync(join(reportDir, `${name}.diff.png`), PNG.sync.write(diff));
  record(`visual ${name}`, "Failed", `${pixels} differing pixels; see ${name}.diff.png`);
}

// Emoji icons (no network), a 30-day custom period started 10 days ago (always "20 days" left),
// fixed prices: the view renders the same on any date.
async function seed(page, label) {
  const start = dayKey(new Date(Date.now() - 10 * 864e5));
  await page.evaluate(async ({ id, label, start, prefix }) => {
    const store = app.plugins.plugins[id].store;
    const rows = [
      { name: `${prefix} ${label} Music streaming`, priceText: "9.99", emoji: "🎵" },
      { name: `${prefix} ${label} Cloud storage with a deliberately long service name`, priceText: "2.49", emoji: "☁️" },
      { name: `${prefix} ${label} Video`, priceText: "15.49", emoji: "🎬" },
    ];
    for (const row of rows) {
      await store.addSubscription({ name: row.name, priceText: row.priceText, currencyCode: "USD", billingPeriod: "custom",
        customBillingPeriodDays: 30, startDate: start, icon: { mode: "emoji", emoji: row.emoji } });
    }
  }, { id: pluginId, label, start, prefix: PREFIX });
}

async function openView(page) {
  await page.evaluate(async ({ id, type }) => {
    app.commands.executeCommandById(`${id}:open-subscriptions`);
    for (let i = 0; i < 50 && !app.workspace.getLeavesOfType(type)[0]; i++) await new Promise((r) => setTimeout(r, 100));
    // On mobile the sidebar is a drawer whose active tab may be another view: reveal ours.
    const leaf = app.workspace.getLeavesOfType(type)[0];
    if (leaf) await app.workspace.revealLeaf(leaf);
  }, { id: pluginId, type: VIEW });
  const view = page.locator(`.${VIEW}:visible`).first();
  await view.waitFor({ timeout: 10000 });
  return view;
}

async function runVisual(page, key, others) {
  if (others) return record("visual subscriptions view", "Blocked", `${others} subscription(s) not owned by this suite would appear in the view; use an empty test vault`);
  await seed(page, "Visual");
  const view = await openView(page);
  for (const [name, width] of [["view-1440", 1440], ["view-420", 420]]) {
    await setWindow(page, { x: 0, y: 0, width, height: 900 });
    await delay(600);
    await compareShot(name, view, key);
  }
}

async function runMobile(page, errors, dataPath) {
  const before = errors.length;
  await setWindow(page, { x: 0, y: 0, width: 400, height: 860 });
  await page.evaluate(() => { app.emulateMobile(true); });
  await page.waitForFunction((id) => document.body.classList.contains("is-mobile") && window.app?.workspace?.layoutReady && !!window.app.plugins?.plugins[id], pluginId, { timeout: 30000 });
  const missing = await page.evaluate((id) => ["open-subscriptions", "add-subscription"].map((c) => `${id}:${c}`).filter((c) => !app.commands.commands[c]), pluginId);
  await seed(page, "Mobile");
  const view = await openView(page);
  const cards = await view.locator(".subscription-calculator-card", { hasText: `${PREFIX} Mobile` }).count();
  // The Add dialog must open on mobile and close without writing anything.
  const readData = () => page.evaluate(async (id) => JSON.stringify(await app.plugins.plugins[id].loadData()), pluginId);
  const beforeData = await readData();
  await page.evaluate((id) => app.commands.executeCommandById(`${id}:add-subscription`), pluginId);
  const modal = page.locator(".modal .subscription-calculator-modal");
  const opened = await modal.waitFor({ timeout: 5000 }).then(() => true, () => false);
  mkdirSync(reportDir, { recursive: true });
  await page.screenshot({ path: join(reportDir, "mobile.png") });
  if (opened) { await page.keyboard.press("Escape"); await modal.waitFor({ state: "detached", timeout: 5000 }).catch(() => {}); }
  await delay(500);
  const afterData = await readData();
  const problems = [];
  if (missing.length) problems.push(`commands missing: ${missing.join(", ")}`);
  if (cards < 3) problems.push(`view shows ${cards} suite cards, expected 3`);
  if (!opened) problems.push("Add dialog did not open");
  if (beforeData !== afterData) problems.push("closing the Add dialog changed the saved data");
  if (errors.length > before) problems.push(`${errors.length - before} console error(s): ${errors.slice(before, before + 3).join(" | ")}`);
  record("mobile emulation: view, Add dialog and commands work, no errors", problems.length ? "Failed" : "Passed", problems.join("; "));
}

let browser, page, bounds, viewWasOpen = true, exit = 0;
const errors = [];
try {
  ({ browser, page } = await attach());
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  const pre = await page.evaluate(({ id, prefix, type }) => {
    const plugin = app.plugins.plugins[id];
    const subs = plugin?.store?.getVisibleSubscriptions?.() ?? [];
    return {
      loaded: !!plugin, ours: subs.filter((s) => s.name.startsWith(prefix)).length, others: subs.filter((s) => !s.name.startsWith(prefix)).length,
      mobile: document.body.classList.contains("is-mobile"), viewOpen: app.workspace.getLeavesOfType(type).length > 0,
      version: (() => { try { return window.require("electron").ipcRenderer.sendSync("version"); } catch { return "unknown"; } })(),
    };
  }, { id: pluginId, prefix: PREFIX, type: VIEW });
  if (!pre.loaded) throw blocked(`plugin ${pluginId} is not loaded in this window`);
  if (pre.ours) throw blocked(`${pre.ours} "${PREFIX}" subscription(s) already exist; a previous run did not clean up, inspect and remove them`);
  if (pre.mobile) throw blocked("the window is already in mobile emulation");
  viewWasOpen = pre.viewOpen;
  bounds = await page.evaluate(() => window.require("electron").remote.getCurrentWindow().getBounds());
  if (only.has("visual")) await runVisual(page, `${proc.platform}-${pre.version}`, pre.others);
  if (only.has("mobile")) await runMobile(page, errors);
} catch (error) {
  record("visual suite", error.blocked ? "Blocked" : "Failed", error.message);
} finally {
  if (page) { // restore everything the suite touched, even after a failure
    await page.keyboard.press("Escape").catch(() => {});
    // Leaving mobile emulation rebuilds the UI (the page context is replaced): do it alone, then wait.
    if (await page.evaluate(() => document.body.classList.contains("is-mobile")).catch(() => false)) {
      await page.evaluate(() => { app.emulateMobile(false); }).catch(() => {});
      await page.waitForFunction((id) => !document.body.classList.contains("is-mobile") && window.app?.workspace?.layoutReady && !!window.app.plugins?.plugins[id], pluginId, { timeout: 30000 })
        .catch((error) => record("cleanup", "Failed", `mobile emulation did not switch off: ${error.message}`));
    }
    await page.evaluate(async ({ id, prefix, bounds, viewWasOpen, type }) => {
      const store = app.plugins.plugins[id]?.store;
      for (const s of store?.getVisibleSubscriptions?.() ?? []) if (s.name.startsWith(prefix)) await store.deleteSubscription(s.id);
      if (!viewWasOpen) app.workspace.getLeavesOfType(type).forEach((leaf) => leaf.detach());
      if (bounds) window.require("electron").remote.getCurrentWindow().setBounds(bounds);
    }, { id: pluginId, prefix: PREFIX, bounds, viewWasOpen, type: VIEW }).catch((error) => record("cleanup", "Failed", error.message));
  }
  await browser?.close().catch(() => {});
  const statuses = results.map((r) => r.status);
  const overall = statuses.includes("Failed") ? "Failed" : statuses.includes("Blocked") ? "Blocked" : "Passed";
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, "visual.json"), JSON.stringify({ overall, results }, null, 1));
  proc.stdout.write(`${overall} — visual report: ${reportDir}\n`);
  exit = { Passed: 0, Failed: 1, Blocked: 2 }[overall];
}
proc.exit(exit);
