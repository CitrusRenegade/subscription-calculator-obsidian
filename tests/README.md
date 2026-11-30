## Commands

| Command | Checks |
| --- | --- |
| `npm test` | Test typecheck and Vitest suites |
| `npm run check` | Tests, build, Obsidian/CSS lint and manifest |
| `npm run test:regressions` | Baseline tests, then ten deliberately broken variants; source files stay unchanged |
| `npm run test:mcp-conformance` | Opt-in: official MCP conformance scenarios against the real server (needs network for `npx`) |
| `npm run smoke:native` | Opt-in checks in real Obsidian; separate from headless checks and CI |

For shuffled tests, run the typecheck first, then `npx vitest run --sequence.shuffle --sequence.seed=42`.

## Test boundaries

- Node tests cover money, dates, migrations, persistence, agent operations, the MCP server and client round trips, and icon races.
- jsdom tests use actual UI components with the Obsidian adapter in `helpers/obsidianDom.ts`. Plugin API tests use `obsidianMock.ts`.
- Shared fixtures live in `helpers/storeFixture.ts` and `helpers/subscriptionFactory.ts`; deferred operations and timers use `helpers/deferred.ts` and `helpers/timers.ts`. Settle owned operations before disposing stores or resetting timers.
- Headless tests do not prove native focus, layout, settings popouts or plugin reload behavior.

## Native smoke

The runner checks the exact vault and loaded plugin, records versions, revision and artifact hashes, and writes `report.md` plus `evidence/*.png` outside the repository. If a probe cannot finish, the report marks the revision, dirty state or artifact comparison unavailable instead of inferring a clean tree or a mismatch. If CDP close times out, the runner writes the report before forcing its already-decided exit code.

Requirements: a visible, unminimized test window and a painting renderer. OS foreground focus is diagnostic; focus-sensitive steps check the actual input. A native-window or renderer-readiness timeout blocks that scenario before its first assertion; failures after readiness remain Failed. Renderer screenshots do not prove desktop exposure through overlapping windows.

### Configuration and execution

Read machine settings from local `AGENTS.md`. Pass flags or environment variables explicitly; the runner does not parse that file or assume a machine target. Flags take precedence.

| Flag | Environment |
| --- | --- |
| `--vault-name` | `SMOKE_NATIVE_VAULT_NAME` |
| `--vault-path` | `SMOKE_NATIVE_VAULT_PATH` |
| `--cdp-endpoint` | `SMOKE_NATIVE_CDP_ENDPOINT` |
| `--display` | `SMOKE_NATIVE_DISPLAY` |

The first three are required. Display is required for placement; `--skip-place` preserves an independently verified fitting window. Placement fractions default to 0.72/0.87. Use `--placement-helper` for a devkit helper outside the auto-discovered Claude cache.

Optional: `--plugin-id` defaults to the manifest; `--report-dir` defaults to `../subscription-calculator-smoke-runs`. Their environment equivalents are `SMOKE_NATIVE_PLUGIN_ID` and `SMOKE_NATIVE_REPORT_DIR`.

1. Launch the configured vault with its CDP port if needed. Prepare the window using the devkit live guide; do not kill or restart a working endpoint.
2. Set the environment above, then run `npm run smoke:native`. Alternatively, pass the equivalent flags after `--`.
3. Inspect the report and cleanup result. Missing configuration exits before app interaction.

Options:

- `--list`: list scenario IDs; no configuration required.
- `--scenario=<id[,id]>`: run selected scenarios.
- `--scenario-budget=<ms>` / `SMOKE_NATIVE_SCENARIO_BUDGET`: optional wall-clock budget per scenario; an overrun reports Failed and the runner still runs cleanup.
- `--demo-failure --demo-blocked`: add demonstrations that must report Failed and Blocked respectively, then clean up.

### Scenarios

| ID | Observable result |
| --- | --- |
| `s1-icon-drafts` | Add/Edit icon controls and drafts survive mode switches; cancellation discards changes |
| `s2-sibling-price-draft` | Saving one card preserves another editor's draft and focus; click-away commits once |
| `s3-currency-save-focus` | Pending save locks fields/buttons and ignores typing; save persists once, closes, and reopens editable |
| `s4-reload-persistence` | Obsidian's own CLI resolves the exact vault; reload preserves data/settings without duplicate registration |
| `s5-date-refresh` | With a distinct visible main-area leaf and no local-date rollover, a reversible Date-only shim triggers countdown refresh without a save; timers keep running |
| `s6-summary-geometry` | At actual sidebar widths of 600/320px, scrolling shows/hides the floating total; stable measurements verify text clears the status bar, reserved space matches panel height, and the view fits the window |
| `s7-form-busy` | A gate-held Add save freezes fields and the action button and persists once on release; a failed Edit save keeps the dialog open, unfrozen, with its error notice, and a retry persists once; icon refresh keeps the draft editable while only Save/Refresh freeze, and a dirty Cancel-discard writes nothing |

S3 establishes draft/selection before saving; it checks fresh initial focus after reopening, not focus continuity through a disabled or closed modal. S6 widths are controlled layout setup, restored afterwards. S7 requires icon downloads to be enabled (`faviconProvider` is not `none`) and tolerates an offline icon outcome: the pass condition is the freeze/editability contract, not network success. S5 reports Blocked when no distinct or activatable alternate leaf exists, and Failed when the ribbon click or the return to the subscriptions view itself fails.

Exit codes: **0** all Passed with complete cleanup; **1** at least one Failed; **2** Blocked or incomplete cleanup without failures; **3** configuration/harness error.

### Cleanup and recovery

Native tests create only identified `SMOKE` fixtures through the UI. They record settings before changes and restore fixtures, settings, sidebar width, Date and runtime instrumentation. Headless probes do not touch vault data.

Each scenario records a pre-scenario ownership baseline. A plugin dialog already open on the main page blocks that scenario and is never touched; a settings popout that this run did not open is never adopted, cleaned, or closed — scenarios that need settings are Blocked while it is open, and the runner closes only a settings window it opened itself. Dialog cleanup passes are bounded, tracked, and fenced: an overrunning pass is aborted at its next action boundary and settled before fixture restoration starts. When dialog state cannot be confirmed, fixture restoration is skipped, registered fixture/settings intents and persisted residue are reported, cleanup stays incomplete, and later scenarios are Blocked.

After interruption:

1. Read the run report and remove only its identified fixtures through the UI.
2. Restore the original settings (`Confirm before delete`, `Total position`, `Show disabled`) and sidebar width.
3. Restore runtime wrappers on their original instances; never copy an old bound method onto a reloaded plugin.
4. Restore a remaining Date shim with `restoreRealDate` from `lib/inject.mjs`; plugin reload alone does not clear it. If recovery is unsafe, gracefully restart the test app after resolving pending prompts, then verify persisted data separately.

Never reset the vault, bulk-delete data or restore a backup as routine cleanup.

### Host notes and manual checks

- Settings navigation uses `app.setting.open/close` as setup. A temporary marker on the verified vault's `app.setting.popout.win` proves popout ownership and is then removed. Dialog cleanup and screenshots may use only the settings popout the run opened itself (verified by that marker); pre-existing popouts and unrelated pages are left untouched. Tested controls use real input.
- The save gate holds completion after the underlying write, not the disk write itself. `fail` mode rejects before the underlying write, so scenarios can drive a genuinely failed save that never reaches data.json.
- Enter/arrow keydown delivery to number inputs was unreliable in the tested CDP environment. Native scenarios use blur; Enter remains covered by unit tests.
- Still manual: desktop composition, third-party themes, editor-popout variants and mobile.
- Desktop-only tooling causes documented Node API lint warnings. Electron probes and test instrumentation stay outside the production bundle.


## Visual and mobile checks (any OS, `npm run test:visual`)

`tests/native/visual.mjs` attaches over CDP to a running Obsidian (a live test window started with `--remote-debugging-port=9222`, or the headless harness) and checks the plugin's UI against image baselines plus a mobile-emulation smoke. It owns its fixtures, refuses to run over leftovers, and restores the window size, mobile mode, settings and fixtures afterwards. Baselines live in `tests/native/baselines/<platform>-<obsidian version>/`; a missing one is written and reported Blocked, never Passed. Compare with `pixelmatch`, no system tools needed.

`npm run test:visual -- --cdp-endpoint=http://127.0.0.1:9222 --vault=NAME [--only=visual,mobile] [--update-baselines]`

## Headless Linux harness (`npm run test:headless`)

Runs the plugin in a real Obsidian on a machine without a screen: one throwaway instance per run (own profile, vault copy from `tests/headless/seed-vault`, Xvfb display, CDP port on 127.0.0.1, CLI socket), then the shared visual/mobile checks and the native tests against it. `--matrix` repeats it for every build in `tests/headless/obsidian-versions.txt`; `--only=`, `--update-baselines`, `--keep` and `--hold` (leave the instance running to poke at over CDP) are in the header of `tests/headless/run.mjs`. Results and evidence land in `.headless-artifacts/<run>/`. Exit 0 Passed, 1 Failed, 2 Blocked. The run checks its requirements first and says what is missing.

### Requirements

- Linux with `Xvfb` and `openbox` (a window manager, so Electron gets real focus); the usual Electron libraries (GTK 3, NSS, ALSA, GBM) and Noto fonts incl. color emoji.
- Each Obsidian version from `obsidian-versions.txt` extracted to `$OBSIDIAN_HOME/versions/<version>/app` (default `/opt/obsidian-dev`), with `chrome-sandbox` owned by root and mode 4755.
- When run as root: an unprivileged user (`obsidian-test`, or `OBSIDIAN_TEST_USER`) that Obsidian, Xvfb and openbox drop to; it must be able to enter `$OBSIDIAN_HOME`. Run as a normal user and they simply run as you.
- `npm ci` done.

### Setting it up quickly

- On Debian/Ubuntu one `apt-get install xvfb openbox fonts-noto-core fonts-noto-color-emoji libgtk-3-0t64 libnss3 libasound2t64 libgbm1` covers the packages (drop `t64` before Ubuntu 24.04).
- Obsidian: download `Obsidian-<version>.AppImage` from the obsidianmd/obsidian-releases GitHub release and run it with `--appimage-extract`; no FUSE needed. The release asset's SHA-256 is in `gh api repos/obsidianmd/obsidian-releases/releases/tags/v<version>`. Then `chmod 4755` its `chrome-sandbox`.
- Ubuntu 24.04 blocks the unprivileged user namespaces Chromium would otherwise use, which is why the SUID helper matters. Obsidian itself starts its renderer unsandboxed (plugins need Node), so the separate user is the real boundary when you are root.
- Public Linux builds sometimes skip versions (no 1.13.0–1.13.3); test the oldest one at or above `minAppVersion`.
- Visual baselines are only valid for the machine that made them (fonts, scale). On a new machine, run with `--update-baselines`, look at the images, commit them.
