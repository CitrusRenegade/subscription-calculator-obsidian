// Headless Linux harness: one isolated real Obsidian per run (own profile, vault copy, Xvfb
// display with openbox, CDP port and CLI socket), then native tests, visual baselines and mobile
// emulation. Machine requirements: tests/README.md.
// Usage: node tests/headless/run.mjs [--only=native,visual,mobile] [--obsidian=<version>|--matrix]
//        [--update-baselines] [--keep] [--hold]. Exit 0 Passed, 1 Failed, 2 Blocked.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const option = (key, fallback) => argv.find(v => v.startsWith(`--${key}=`))?.slice(key.length + 3) ?? fallback;
const only = new Set(option('only', 'native,visual,mobile').split(','));
// Obsidian builds to test (one version per line, newest first), extracted under OBSIDIAN_HOME/versions/<version>/app.
const versions = readFileSync(join(here, 'obsidian-versions.txt'), 'utf8').split('\n')
  .map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => l.split(/\s+/)[0]);
const obsidianHome = process.env.OBSIDIAN_HOME || '/opt/obsidian-dev';
const obsidianBin = process.env.OBSIDIAN_BIN || join(obsidianHome, 'versions', option('obsidian', versions[0]), 'app', 'obsidian');
const obsidianCli = join(dirname(obsidianBin), 'obsidian-cli');
// Run as root: Obsidian, Xvfb and openbox drop to an unprivileged user. Run as a normal user: they run as you.
const isRoot = process.getuid() === 0;
const testUser = isRoot ? (process.env.OBSIDIAN_TEST_USER || 'obsidian-test') : userInfo().username;
let runAs = {};
let testHome = homedir();
let chromium;
const pluginId = JSON.parse(readFileSync(join(repo, 'manifest.json'), 'utf8')).id;

const runId = `headless-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
const base = `/tmp/rao-${Math.random().toString(36).slice(2, 8)}`; // short: CLI socket path must fit 107 bytes
const artifacts = join(repo, '.headless-artifacts', runId);
const vaultName = `vault-${runId}`;
const vaultPath = join(base, vaultName);
const userData = join(base, 'profile');
const runtimeDir = join(base, 'x');
const childTmp = join(base, 'tmp');
const results = [];
const consoleLines = [];
let xvfb, wm, obsidian, browser, page, display, obsidianVersion = 'unknown';

const log = (...a) => process.stdout.write(`[headless] ${a.join(' ')}\n`);
const record = (name, status, detail = '') => { results.push({ name, status, detail }); process.stdout.write(`${status}: ${name}${detail ? ` — ${detail}` : ''}\n`); };
const freePort = () => new Promise(ok => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

// Checks the machine before touching anything and names the one command that fixes it.
function preflight() {
  const problems = [];
  const have = cmd => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
  for (const cmd of ['Xvfb', 'openbox', ...(only.has('visual') ? ['compare'] : [])]) if (!have(cmd)) problems.push(`${cmd} is not installed`);
  if (!existsSync(obsidianBin)) problems.push(`Obsidian not found at ${obsidianBin}`);
  else {
    const sandbox = join(dirname(obsidianBin), 'chrome-sandbox');
    const st = existsSync(sandbox) ? statSync(sandbox) : null;
    if (!st || st.uid !== 0 || !(st.mode & 0o4000)) problems.push(`${sandbox} is not SUID root (needed for Chromium's sandbox)`);
  }
  if (isRoot) {
    const id = spawnSync('id', ['-u', testUser], { encoding: 'utf8' });
    if (id.status !== 0) problems.push(`user ${testUser} does not exist`);
    else {
      runAs = { uid: Number(id.stdout), gid: Number(execFileSync('id', ['-g', testUser], { encoding: 'utf8' })) };
      testHome = execFileSync('getent', ['passwd', testUser], { encoding: 'utf8' }).split(':')[5];
      if (existsSync(obsidianBin) && spawnSync('runuser', ['-u', testUser, '--', 'test', '-x', obsidianBin]).status !== 0) problems.push(`${testUser} cannot execute ${obsidianBin} (a parent directory is not readable for other users)`);
    }
  }
  const depsMissing = !existsSync(join(repo, 'node_modules', 'playwright'));
  if (depsMissing) problems.push('node_modules/playwright is missing');
  if (problems.length) {
    const hint = depsMissing && problems.length === 1 ? 'npm ci' : 'see tests/README.md "Headless Linux harness" -> Requirements';
    throw Object.assign(new Error(`environment not ready:\n  - ${problems.join('\n  - ')}\n  Fix: ${hint}`), { blocked: true });
  }
}

// --matrix: run this harness once per pinned Obsidian version, newest first; report the worst result.
if (flag('matrix')) {
  const passOn = argv.filter(a => a !== '--matrix' && !a.startsWith('--obsidian='));
  let worst = 0;
  for (const version of versions) {
    process.stdout.write(`\n=== Obsidian ${version} ===\n`);
    const { status } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...passOn, `--obsidian=${version}`], { stdio: 'inherit' });
    // Failed (1) outranks Blocked (2), which outranks Passed (0); any other exit counts as Failed.
    const code = status === 0 || status === 2 ? status : 1;
    if (code === 1 || (code === 2 && worst === 0)) worst = code;
  }
  process.stdout.write(`\nMatrix: ${['Passed', 'Failed', 'Blocked'][worst]} across ${versions.join(', ')}\n`);
  process.exit(worst);
}

function staleBuildGuard() {
  const built = statSync(join(repo, 'main.js')).mtimeMs;
  const newest = [];
  const walk = dir => readdirSync(dir, { withFileTypes: true }).forEach(e => {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p); else newest.push([p, statSync(p).mtimeMs]);
  });
  walk(join(repo, 'src'));
  for (const f of ['manifest.json', 'styles.css']) newest.push([join(repo, f), statSync(join(repo, f)).mtimeMs]);
  const stale = newest.filter(([, m]) => m > built).map(([p]) => p.slice(repo.length + 1));
  if (stale.length) throw Object.assign(new Error(`main.js is older than: ${stale.join(', ')}. Run npm run build.`), { blocked: true });
}

function provision() {
  for (const d of [base, userData, runtimeDir, childTmp, artifacts]) mkdirSync(d, { recursive: true });
  chmodSync(runtimeDir, 0o700);
  cpSync(join(here, 'seed-vault'), vaultPath, { recursive: true });
  const pluginDir = join(vaultPath, '.obsidian', 'plugins', pluginId);
  mkdirSync(pluginDir, { recursive: true });
  for (const f of ['main.js', 'manifest.json', 'styles.css']) copyFileSync(join(repo, f), join(pluginDir, f));
  writeFileSync(join(userData, 'obsidian.json'), JSON.stringify({
    vaults: { [Math.random().toString(16).slice(2, 18)]: { path: vaultPath, ts: Date.now(), open: true } },
    cli: true, updateDisabled: true,
  }));
  // The bundled CLI on PATH as `obsidian`, so tests that shell out to it reach this instance.
  mkdirSync(join(base, 'bin'));
  symlinkSync(obsidianCli, join(base, 'bin', 'obsidian'));
  if (isRoot) execFileSync('chown', ['-R', `${testUser}:${testUser}`, base]);
  chmodSync(base, 0o755);
}

async function launch() {
  ({ chromium } = await import('playwright'));
  for (display = 100; existsSync(`/tmp/.X11-unix/X${display}`) || existsSync(`/tmp/.X${display}-lock`); display++);
  xvfb = spawn('Xvfb', [`:${display}`, '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'], { ...runAs, stdio: 'ignore', detached: true });
  await delay(800);
  // A real window manager gives Electron genuine activation and focus events, as on a desktop.
  wm = spawn('openbox', ['--sm-disable'], { ...runAs, env: { PATH: process.env.PATH, HOME: testHome, DISPLAY: `:${display}` }, stdio: 'ignore', detached: true });
  await delay(500);
  const port = await freePort();
  const env = { ...process.env, DISPLAY: `:${display}`, XDG_RUNTIME_DIR: runtimeDir };
  const out = (await import('node:fs')).openSync(join(artifacts, 'obsidian.log'), 'a');
  obsidian = spawn(obsidianBin, [
    '--disable-gpu', '--force-device-scale-factor=1', `--user-data-dir=${userData}`,
    '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
  ], { ...runAs, env: { PATH: process.env.PATH, HOME: testHome, LANG: 'en_US.UTF-8', DISPLAY: env.DISPLAY, XDG_RUNTIME_DIR: runtimeDir }, stdio: ['ignore', out, out], detached: true });
  for (let i = 0; i < 60 && !page; i++) {
    await delay(500);
    try {
      browser ??= await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('app://'));
    } catch { browser = undefined; }
  }
  if (!page) throw Object.assign(new Error('Obsidian window did not appear over CDP'), { blocked: true });
  page.on('console', m => consoleLines.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => consoleLines.push(`[pageerror] ${e.message}`));
  await page.waitForFunction(() => window.app?.workspace?.layoutReady, null, { timeout: 30000 });
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.textContent.includes('Trust author'))?.click());
  await page.waitForFunction(id => !!window.app.plugins.plugins[id], pluginId, { timeout: 20000 });
  // Trusting the vault briefly replaces the execution context; retry until the window settles.
  for (let attempt = 1; ; attempt++) {
    try {
      await delay(300);
      await page.waitForFunction(id => window.app?.workspace?.layoutReady && !!window.app.plugins.plugins[id], pluginId, { timeout: 20000 });
      await page.evaluate(() => { window.require('electron').remote.getCurrentWindow().setBounds({ x: 0, y: 0, width: 1440, height: 900 }); });
      break;
    } catch (e) { if (attempt >= 5) throw e; }
  }
  // The native smoke expects a used vault: let the plugin write its own data.json once.
  await page.evaluate(async id => { await window.app.plugins.plugins[id].savePluginData(); }, pluginId);
  if (!existsSync(join(vaultPath, '.obsidian', 'plugins', pluginId, 'data.json'))) throw new Error('plugin did not write data.json');
  // Trusting the vault opens Settings in its own window; close it so the main window is the
  // only one, then activate the main window through Electron and require both Electron and
  // the DOM to agree it is focused (the window manager makes this a real activation).
  for (let attempt = 1; ; attempt++) {
    const state = await page.evaluate(() => {
      if (window.app.setting?.popout?.win && !window.app.setting.popout.win.closed) window.app.setting.close();
      const win = window.require('electron').remote.getCurrentWindow();
      win.focus();
      return { settings: !!(window.app.setting?.popout?.win && !window.app.setting.popout.win.closed), electron: win.isFocused(), dom: document.hasFocus() };
    }).catch(() => null);
    if (state && !state.settings && state.electron && state.dom) break;
    if (attempt >= 10) throw Object.assign(new Error(`main window never became the focused only window: ${JSON.stringify(state)}`), { blocked: true });
    await delay(500);
  }
  const version = obsidianVersion = await page.evaluate(() => { try { return window.require('electron').ipcRenderer.sendSync('version'); } catch { return 'unknown'; } });
  writeFileSync(join(artifacts, 'environment.json'), JSON.stringify({ obsidian: version, display, port, cdp: `http://127.0.0.1:${port}`, vaultPath, revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim() }, null, 1));
  // Prove the privilege drop and the sandbox instead of assuming them.
  // Every Obsidian process must run as the test user. Obsidian itself starts its renderer with
  // --no-sandbox (plugins need Node), so the sandbox claim is checked on the main process only.
  const procs = execFileSync('ps', ['-o', 'uid=,args=', '--ppid', String(obsidian.pid), '-p', String(obsidian.pid)], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim());
  const wrongUser = procs.filter(l => Number(l.split(/\s+/)[0]) !== (isRoot ? runAs.uid : process.getuid()));
  if (!procs.length || wrongUser.length) throw Object.assign(new Error(`Obsidian processes not running as ${testUser}: ${wrongUser.join(' | ').slice(0, 300)}`), { blocked: true });
  if (procs[0].includes('--no-sandbox') || !procs.some(l => l.includes('chrome-sandbox'))) throw Object.assign(new Error('Chromium sandbox helper is not active for the main process'), { blocked: true });
  log(`Obsidian ${version} on :${display}, CDP ${port}, vault ${vaultPath}`);
  return { ...env, CDP_ENDPOINT: `http://127.0.0.1:${port}` };
}

function runNative(env) {
  // The smoke runner attaches over CDP itself; window placement is a Windows helper, and
  // the harness already sized and focused the window, so placement is skipped here.
  const reportDir = join(artifacts, 'native');
  let code = 0;
  try {
    execFileSync('node', [join(repo, 'tests/native/run-native-smoke.mjs'), `--vault-name=${vaultName}`, `--vault-path=${vaultPath}`,
      `--cdp-endpoint=${env.CDP_ENDPOINT}`, '--skip-place', `--report-dir=${reportDir}`],
    { env: { ...env, PATH: `${join(base, 'bin')}:${process.env.PATH}`, TMPDIR: childTmp, SMOKE_NATIVE_READ_LOG: join(artifacts, 'native-readlog.jsonl') }, stdio: 'inherit', timeout: 900000 });
  } catch (e) { code = e.status ?? 1; }
  const status = { 0: 'Passed', 1: 'Failed', 2: 'Blocked' }[code] ?? 'Failed';
  record('native smoke (tests/native)', status, `exit ${code}, report in native/`);
}

const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Deterministic fixtures: emoji icons (no network), a 30-day custom period started
// 10 days ago (always "20 days" left), fixed prices, so the view renders the same on any date.
async function seedSubscriptions(prefix) {
  const start = dayKey(new Date(Date.now() - 10 * 864e5));
  await page.evaluate(async ({ id, prefix, start }) => {
    const store = window.app.plugins.plugins[id].store;
    const rows = [
      { name: `${prefix} Music streaming`, priceText: '9.99', emoji: '🎵' },
      { name: `${prefix} Cloud storage with a deliberately long service name`, priceText: '2.49', emoji: '☁️' },
      { name: `${prefix} Video`, priceText: '15.49', emoji: '🎬' },
    ];
    for (const row of rows) {
      await store.addSubscription({ name: row.name, priceText: row.priceText, currencyCode: 'USD', billingPeriod: 'custom',
        customBillingPeriodDays: 30, startDate: start, icon: { mode: 'emoji', emoji: row.emoji } });
    }
  }, { id: pluginId, prefix, start });
}

async function openView() {
  await page.evaluate(async id => {
    window.app.commands.executeCommandById(`${id}:open-subscriptions`);
    for (let i = 0; i < 50 && !window.app.workspace.getLeavesOfType('subscription-calculator-view')[0]; i++) await new Promise(r => setTimeout(r, 100));
    // On mobile the sidebar is a drawer whose active tab may be another view: reveal ours.
    const leaf = window.app.workspace.getLeavesOfType('subscription-calculator-view')[0];
    if (leaf) await window.app.workspace.revealLeaf(leaf);
  }, pluginId);
  const view = page.locator('.subscription-calculator-view:visible').first();
  await view.waitFor({ timeout: 10000 });
  return view;
}

async function compareShot(name, locator) {
  const actual = join(artifacts, `${name}.png`);
  // Baselines are per Obsidian version: different builds render differently.
  mkdirSync(join(here, 'baselines', obsidianVersion), { recursive: true });
  const baseline = join(here, 'baselines', obsidianVersion, `${name}.png`);
  await locator.screenshot({ path: actual, animations: 'disabled' });
  if (flag('update-baselines') || !existsSync(baseline)) {
    copyFileSync(actual, baseline);
    return record(`visual ${name}`, 'Blocked', 'baseline written; review it and rerun');
  }
  try {
    execFileSync('compare', ['-metric', 'AE', '-fuzz', '2%', actual, baseline, join(artifacts, `${name}.diff.png`)], { stdio: 'pipe' });
    record(`visual ${name}`, 'Passed');
  } catch (e) {
    const pixels = String(e.stderr).trim();
    record(`visual ${name}`, 'Failed', `${pixels} differing pixels (or size changed); see ${name}.diff.png`);
  }
}

const setWindow = (width, height) => page.evaluate(({ width, height }) =>
  window.require('electron').remote.getCurrentWindow().setBounds({ x: 0, y: 0, width, height }), { width, height });

async function runVisual() {
  // Earlier steps leave transient Notices (e.g. the native smoke's save-gate messages); clear them so shots compare the view only.
  await page.evaluate(() => document.querySelectorAll('.notice').forEach(n => n.remove()));
  await seedSubscriptions('Visual');
  const view = await openView();
  for (const [name, width] of [['view-1440', 1440], ['view-420', 420]]) {
    await setWindow(width, 900);
    await delay(600);
    await compareShot(name, view);
  }
  await setWindow(1440, 900);
}

async function runMobile() {
  const errorsBefore = consoleLines.filter(l => /\[(error|pageerror)\]/.test(l)).length;
  await setWindow(400, 860);
  await page.evaluate(() => window.app.emulateMobile(true));
  await page.waitForFunction(id => document.body.classList.contains('is-mobile') && window.app?.workspace?.layoutReady && !!window.app.plugins.plugins[id], pluginId, { timeout: 30000 });
  const missing = await page.evaluate(id => ['open-subscriptions', 'add-subscription'].map(c => `${id}:${c}`).filter(c => !window.app.commands.commands[c]), pluginId);
  await seedSubscriptions('Mobile');
  const view = await openView();
  const cards = await view.locator('.subscription-calculator-card').count();
  // The Add dialog must open on mobile and close without writing anything.
  const before = readFileSync(join(vaultPath, '.obsidian', 'plugins', pluginId, 'data.json'), 'utf8');
  await page.evaluate(id => window.app.commands.executeCommandById(`${id}:add-subscription`), pluginId);
  const modal = page.locator('.modal .subscription-calculator-modal');
  const opened = await modal.waitFor({ timeout: 5000 }).then(() => true, () => false);
  await page.screenshot({ path: join(artifacts, 'mobile.png') });
  if (opened) { await page.keyboard.press('Escape'); await modal.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {}); }
  await delay(500);
  const after = readFileSync(join(vaultPath, '.obsidian', 'plugins', pluginId, 'data.json'), 'utf8');
  const errors = consoleLines.filter(l => /\[(error|pageerror)\]/.test(l)).length - errorsBefore;
  const problems = [];
  if (missing.length) problems.push(`commands missing: ${missing.join(', ')}`);
  if (cards < 3) problems.push(`view shows ${cards} cards, expected at least 3`);
  if (!opened) problems.push('Add dialog did not open');
  if (before !== after) problems.push('closing the Add dialog changed data.json');
  if (errors) problems.push(`${errors} console error(s)`);
  record('mobile emulation: view, Add dialog and commands work, no errors', problems.length ? 'Failed' : 'Passed', problems.join('; ') || `${cards} cards rendered on mobile`);
  await page.evaluate(() => window.app.emulateMobile(false));
}

async function collectArtifacts() {
  try {
    if (page) {
      await page.screenshot({ path: join(artifacts, 'final.png') }).catch(() => {});
      const notices = await page.evaluate(() => [...document.querySelectorAll('.notice')].map(n => n.textContent)).catch(() => []);
      writeFileSync(join(artifacts, 'notices.json'), JSON.stringify(notices, null, 1));
      writeFileSync(join(artifacts, 'dom.html'), await page.content().catch(() => ''));
    }
  } finally { writeFileSync(join(artifacts, 'console.log'), consoleLines.join('\n')); }
}

async function teardown() {
  if (flag('hold')) { log(`--hold: instance left running on :${display}; kill with: kill -- -${obsidian?.pid} -${wm?.pid} -${xvfb?.pid}`); return; }
  try { await browser?.close(); } catch { /* already disconnected */ }
  const groups = [obsidian, wm, xvfb].filter(Boolean).map(p => -p.pid);
  const signal = sig => groups.forEach(g => { try { process.kill(g, sig); } catch { /* group already gone */ } });
  const alive = () => groups.some(g => { try { process.kill(g, 0); return true; } catch { return false; } });
  signal('SIGTERM');
  // Electron writes its profile on shutdown; deleting before it exits leaves recreated files behind.
  for (let i = 0; i < 50 && alive(); i++) await delay(100);
  if (alive()) { signal('SIGKILL'); await delay(300); }
  if (!flag('keep')) rmSync(base, { recursive: true, force: true });
}

let exit = 0;
mkdirSync(artifacts, { recursive: true });
try {
  preflight();
  staleBuildGuard();
  provision();
  const env = await launch();
  if (only.has('native')) runNative(env);
  if (only.has('visual')) await runVisual();
  if (only.has('mobile')) await runMobile();
} catch (e) {
  record('harness', e.blocked ? 'Blocked' : 'Failed', e.message);
  writeFileSync(join(artifacts, 'harness-error.txt'), String(e.stack));
} finally {
  await collectArtifacts();
  await delay(200);
  await teardown();
  const statuses = results.map(r => r.status);
  const overall = statuses.includes('Failed') ? 'Failed' : statuses.includes('Blocked') ? 'Blocked' : 'Passed';
  exit = { Passed: 0, Failed: 1, Blocked: 2 }[overall];
  writeFileSync(join(artifacts, 'summary.json'), JSON.stringify({ runId, overall, results }, null, 1));
  process.stdout.write(`\n${overall} — artifacts: ${artifacts}${flag('keep') ? `, instance dir kept: ${base}` : ''}\n`);
  process.exit(exit);
}
