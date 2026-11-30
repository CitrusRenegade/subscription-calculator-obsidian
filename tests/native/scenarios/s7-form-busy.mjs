// Scenario 7: form busy-state contracts around dialog saves and icon refresh.
// (a) An Add-dialog save held by the gate freezes fields and the action button,
// refuses Cancel, and drops typing aimed at the frozen form; releasing it
// persists the fixture exactly once and closes the dialog. (b) A failing
// Edit-dialog save (gate "fail" rejects before the disk write) must keep the
// dialog open, unfreeze it, surface the error notice and keep the rename draft,
// with data.json untouched; a retry in "pass" mode then persists exactly once.
// (c) The Edit dialog's icon refresh runs with lock "none": the draft stays
// editable while only the tracked buttons freeze; both terminal outcomes
// (refreshed / offline failure) pass as long as that freeze-and-release
// contract holds, and a dirty Cancel-discard afterwards writes nothing.
import { bounded, DEFAULT_EVAL_TIMEOUT_MS } from "../lib/limits.mjs";
import { readVaultData, waitForDataQuiet, waitForVaultData } from "../lib/probes.mjs";
import { SAVE_GATE_FAIL_MESSAGE } from "../lib/inject.mjs";

const MODAL = ".modal .subscription-calculator-modal";
// Terminal refresh statuses: success, success with a stale preview, the offline
// failure, and the refresh action's own error path.
const TERMINAL_STATUS = /Icon refreshed|Could not (load|refresh) the website icon/;

export const scenario = {
  id: "s7-form-busy",
  title: "Form busy contracts: held Add save, released failed save, editable icon refresh",
// Abort budget: two fixtures, three dialog sessions and one network-bounded
// refresh whose fetch and background icon commit are observed, never guessed.
  budgetMs: 180000,
  async run(ctx, s) {
    const { page, fixtures, gate } = ctx;
    const nameA = `SMOKE S7 A ${ctx.run.id}`;
    const nameB = `SMOKE S7 B ${ctx.run.id}`;
    const renamedA = `${nameA} renamed`;
    const priceA = "4.20";
    const modal = page.locator(MODAL);

    const existing = await s.do("check the fixture names are free", () => readVaultData(ctx.config));
    if (existing.data.subscriptions.some((item) => item.name === nameA || item.name === nameB)) {
      s.block("fixture subscriptions already exist; a previous cleanup did not complete");
    }
    if (existing.data.settings.faviconProvider === "none") {
      s.block("website icon downloads are disabled in settings; the icon-refresh contract cannot be exercised");
    }

    // Fixture B carries the Service URL for part (c); its creation fires a
    // background icon commit whose late write would fake scenario writes, so the
    // scenario waits for data.json to go quiet before installing the gate.
    await s.do("create fixture B and wait for its background icon work to settle", async () => {
      await fixtures.addSubscription({ name: nameB, price: "2.00", serviceUrl: "example.com" });
      const quiet = await waitForDataQuiet(ctx.config);
      s.expect(quiet.settled, "data.json must settle after fixture B's background icon attempt");
    });

    // --- (a) Add-dialog save: frozen form, released exactly once ---
    await page.locator(".subscription-calculator-add-card").click();
    await modal.waitFor({ state: "visible" });
    await s.do("Add dialog establishes initial focus on Name", () =>
      fixtures.expectInitialFocus(modal, "Name", "Add dialog")
    );
    await s.do("name and price drafts typed", async () => {
      await modal.locator('input[aria-label="Name"]').fill(nameA);
      await modal.locator('input[aria-label="Price"]').fill(priceA);
    });
    // The fixture intent is registered before the save: cleanup tolerates absence.
    fixtures.createdSubscriptions.push({ name: nameA, id: null });

    await gate.install("hold");
    await s.do("Add save starts and freezes fields and the action button", async () => {
      await modal.getByRole("button", { name: "Add", exact: true }).click();
      await gate.waitForCalls(1, 6000);
      for (const aria of ["Name", "Price", "Start date", "Service URL"]) {
        s.expect(await modal.locator(`input[aria-label="${aria}"]`).isDisabled(), `${aria} must freeze while the save is pending`);
      }
      for (const aria of ["Currency", "Billing period", "Icon"]) {
        s.expect(await modal.locator(`select[aria-label="${aria}"]`).isDisabled(), `${aria} must freeze while the save is pending`);
      }
      s.expect(await modal.getByRole("button", { name: "Add", exact: true }).isDisabled(), "Add button must freeze while the save is pending");
      s.expect(!(await modal.getByRole("button", { name: "Cancel", exact: true }).isDisabled()),
        "Cancel is not blanket-frozen; its refusal during the pending save is checked next");
    });
    await s.do("typing during the pending save is dropped and the drafts survive", async () => {
      await page.keyboard.type("ZZZ");
      s.expect((await modal.locator('input[aria-label="Name"]').inputValue()) === nameA, "frozen Name must not accept newer typing");
      s.expect((await modal.locator('input[aria-label="Price"]').inputValue()) === priceA, "frozen Price must keep its draft");
    });
    await s.do("Cancel during the pending save is refused and keeps the dialog open", async () => {
      await modal.getByRole("button", { name: "Cancel", exact: true }).click();
      s.expect(await modal.isVisible(), "a pending save must refuse to close the dialog");
    });
    await ctx.screenshot("s7-add-save-frozen");
    await s.do("released save closes the dialog and persists the subscription once", async () => {
      await gate.releaseAll();
      await gate.awaitSettlement();
      await modal.waitFor({ state: "hidden", timeout: 8000 });
      const saved = await waitForVaultData(
        ctx.config,
        (data) => data.subscriptions.some((item) => item.name === nameA),
        8000,
        `persisted subscription "${nameA}"`
      );
      const records = saved.data.subscriptions.filter((item) => item.name === nameA);
      s.expect(records.length === 1, `subscription must persist exactly once (got ${records.length})`);
      s.expect(records[0].price.amountMinor === 420, `price should persist as 4.20 (got ${records[0].price.amountMinor})`);
      const calls = await gate.calls();
      s.expect(calls === 1, `the released save must be the only save so far (got ${calls})`);
    });

    // --- (b) failing Edit-dialog save: open, unfrozen, error surfaced; retry persists once ---
    const afterA = await s.do("read the post-add data.json baseline", () => readVaultData(ctx.config));
    await s.do("Edit dialog opens with the saved values", async () => {
      const cardA = fixtures.cardLocator(nameA);
      await cardA.waitFor({ state: "visible" });
      await cardA.locator('[aria-label="Edit subscription"]').click();
      await modal.waitFor({ state: "visible" });
      await fixtures.expectInitialFocus(modal, "Name", "Edit dialog");
      s.expect((await modal.locator('input[aria-label="Name"]').inputValue()) === nameA, "edit dialog should hold the saved name");
    });
    await s.do("rename draft typed", async () => {
      await modal.locator('input[aria-label="Name"]').fill(renamedA);
    });
    await gate.setMode("fail");
    await s.do("failing save rejects, keeps the dialog open and unfrozen", async () => {
      await modal.getByRole("button", { name: "Save", exact: true }).click();
      await gate.waitForCalls(2, 6000);
      const failure = page.getByText(SAVE_GATE_FAIL_MESSAGE).first();
      await failure.waitFor({ state: "visible", timeout: 6000 });
      s.expect(await modal.isVisible(), "a failed save must keep the dialog open");
      s.expect(!(await modal.locator('input[aria-label="Name"]').isDisabled()), "Name must unfreeze after the failed save");
      s.expect(!(await modal.getByRole("button", { name: "Save", exact: true }).isDisabled()), "Save must unfreeze after the failed save");
      s.expect(!(await modal.getByRole("button", { name: "Cancel", exact: true }).isDisabled()), "Cancel must be usable after the failed save");
      s.expect((await modal.locator('input[aria-label="Name"]').inputValue()) === renamedA, "the rename draft must survive the failed save");
      const after = await readVaultData(ctx.config);
      s.expect(after.hash === afterA.hash, "a failed save must not write data.json");
      await ctx.screenshot("s7-save-failed");
    });
    await s.do("retry in pass mode closes the dialog and persists the rename once", async () => {
      await gate.setMode("pass");
      await modal.getByRole("button", { name: "Save", exact: true }).click();
      await gate.waitForCalls(3, 6000);
      await modal.waitFor({ state: "hidden", timeout: 8000 });
      const saved = await waitForVaultData(
        ctx.config,
        (data) => data.subscriptions.some((item) => item.name === renamedA),
        8000,
        `persisted rename to "${renamedA}"`
      );
      s.expect(!saved.data.subscriptions.some((item) => item.name === nameA), "the old name must be gone");
      const records = saved.data.subscriptions.filter((item) => item.name === renamedA);
      s.expect(records.length === 1, `the rename must persist exactly once (got ${records.length})`);
      const calls = await gate.calls();
      s.expect(calls === 3, `held add, failed save and retry are the only saves (got ${calls})`);
      // Cleanup tracks the fixture under its current name.
      const registered = fixtures.createdSubscriptions.find((item) => item.name === nameA);
      if (registered) registered.name = renamedA;
    });

    // --- (c) icon refresh under lock "none": editable draft, frozen tracked buttons ---
    await s.do("Edit dialog for fixture B offers the Refresh icon control", async () => {
      const cardB = fixtures.cardLocator(nameB);
      await cardB.waitFor({ state: "visible" });
      await cardB.locator('[aria-label="Edit subscription"]').click();
      await modal.waitFor({ state: "visible" });
      await fixtures.expectInitialFocus(modal, "Name", "Edit dialog for fixture B");
      const refresh = modal.getByRole("button", { name: "Refresh icon", exact: true });
      if (!(await refresh.isVisible().catch(() => false))) {
        s.block("the dialog does not offer Refresh icon for this fixture; the refresh contract cannot be exercised");
      }
    });
    const statusEl = modal.locator('.subscription-calculator-icon-refresh [role="status"]');
    await gate.setMode("hold");
    await s.do("refresh starts: the draft stays editable while tracked buttons freeze", async () => {
      // "Refreshing…" is set synchronously right after the busy targets freeze, before
      // the first await. A MutationObserver armed before the click snapshots every
      // control in that same task, so a refresh that fails in tens of milliseconds
      // (e.g. no icon for the fixture on a fast network, no save for the gate to hold)
      // is still sampled while it runs. Sequential locator probes raced that settle.
      await bounded(modal.evaluate((root) => {
        const status = root.querySelector('.subscription-calculator-icon-refresh [role="status"]');
        const button = (label) => Array.from(root.querySelectorAll("button")).find((el) => el.textContent.trim() === label || el.getAttribute("aria-label") === label);
        const snap = () => ({
          dialogOpen: root.isConnected,
          name: root.querySelector('input[aria-label="Name"]')?.disabled ?? null,
          url: root.querySelector('input[aria-label="Service URL"]')?.disabled ?? null,
          icon: root.querySelector('select[aria-label="Icon"]')?.disabled ?? null,
          save: button("Save")?.disabled ?? null,
          refresh: button("Refresh icon")?.disabled ?? null,
        });
        window.__subcalcRefreshBusy = null;
        const observer = new MutationObserver(() => {
          if (status?.textContent.trim() === "Refreshing…" && !window.__subcalcRefreshBusy) {
            window.__subcalcRefreshBusy = snap();
            observer.disconnect();
          }
        });
        if (status) observer.observe(status, { childList: true, characterData: true, subtree: true });
        return !!status;
      }), DEFAULT_EVAL_TIMEOUT_MS, "arm refresh busy snapshot");
      await modal.getByRole("button", { name: "Refresh icon", exact: true }).click();
      await statusEl.waitFor({ state: "visible", timeout: 8000 }).catch(() => null);
      const busy = await bounded(page.evaluate(() => {
        const value = window.__subcalcRefreshBusy;
        delete window.__subcalcRefreshBusy;
        return value;
      }), DEFAULT_EVAL_TIMEOUT_MS, "read refresh busy snapshot");
      const text = ((await statusEl.textContent().catch(() => "")) ?? "").trim();
      s.expect(busy !== null, `the refresh never entered its busy state (status: "${text}")`);
      s.expect(busy.dialogOpen, "the refresh must keep the dialog open");
      s.expect(busy.name === false, "Name must stay editable during the icon refresh");
      s.expect(busy.url === false, "Service URL must stay editable during the icon refresh");
      s.expect(busy.icon === false, "Icon mode must stay editable during the icon refresh");
      s.expect(busy.save === true, "Save must freeze while the refresh runs");
      s.expect(busy.refresh === true, "Refresh icon must freeze while the refresh runs");
      if (text === "Refreshing…") await ctx.screenshot("s7-icon-refresh-busy");
      return text === "Refreshing…"
        ? "busy state observed with an editable draft"
        : `busy state captured at entry with an editable draft; refresh already settled (status: "${text}")`;
    });
    await s.do("refresh settles into a terminal status; a held icon commit is released", async () => {
      // The refreshed icon's commit save is held by the gate: release it as soon
      // as it arrives so the terminal status can appear.
      const before = await gate.calls();
      const deadline = Date.now() + 40000;
      let text = ((await statusEl.textContent().catch(() => "")) ?? "").trim();
      while (!TERMINAL_STATUS.test(text) && Date.now() < deadline) {
        if ((await gate.calls()) > before) {
          await gate.releaseAll();
          await gate.awaitSettlement();
        }
        await page.waitForTimeout(150); // Playwright-native wait: scenarios import no Node timers
        text = ((await statusEl.textContent().catch(() => "")) ?? "").trim();
      }
      s.expect(TERMINAL_STATUS.test(text), `icon refresh never reported a terminal status (last: "${text}")`);
    });
    await s.do("settled dialog is fully usable again", async () => {
      s.expect(await modal.isVisible(), "the settled refresh must keep the dialog open");
      s.expect(!(await modal.locator('input[aria-label="Name"]').isDisabled()), "Name must stay editable after the refresh");
      s.expect(!(await modal.getByRole("button", { name: "Save", exact: true }).isDisabled()), "Save must unfreeze after the refresh");
      s.expect(!(await modal.getByRole("button", { name: "Refresh icon", exact: true }).isDisabled()), "Refresh icon must unfreeze after the refresh");
    });
    await s.do("dirty Cancel discards without writing", async () => {
      const before = await readVaultData(ctx.config);
      await modal.locator('input[aria-label="Name"]').fill(`${nameB} dirty`);
      await modal.getByRole("button", { name: "Cancel", exact: true }).click();
      const confirm = page.locator(".modal").filter({ hasText: "Discard changes?" });
      await confirm.waitFor({ state: "visible" });
      await confirm.getByRole("button", { name: "Discard changes", exact: true }).click();
      await modal.waitFor({ state: "hidden", timeout: 8000 });
      const after = await readVaultData(ctx.config);
      s.expect(after.hash === before.hash, "discarding the dirty dialog must not write data.json");
      s.expect(after.data.subscriptions.some((item) => item.name === nameB), `fixture "${nameB}" must survive the discarded edit`);
    });
  },
};
