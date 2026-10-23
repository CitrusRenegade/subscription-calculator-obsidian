// Scenario 5: returning to the view after a date change must refresh countdowns
// without writing data. Controlled test-time injection uses a minimal, reversible
// Date-only shim installed over CDP (the view reads the day via `new Date()` and the
// timers keep running normally); production code and the bundle stay untouched,
// and the shim is restored and verified in cleanup — repeat-safe across runs. The
// view re-render is triggered through real UI leaf switching and the plugin's own
// ribbon control, and the no-write claim
// is observed two ways: the save-gate call count and unchanged data.json bytes.
import { setTimeout as sleep } from "node:timers/promises";
import { bounded, DEFAULT_EVAL_TIMEOUT_MS } from "../lib/limits.mjs";
import { installFixedDate, restoreRealDate } from "../lib/inject.mjs";
import { readVaultData } from "../lib/probes.mjs";
import { ScenarioBlocked } from "../lib/steps.mjs";

function localDateOnly(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function tomorrowOf(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}

export async function assertCountdownObservation(ctx, steps, expected, observe, message) {
  const text = (await observe())?.trim();
  if (localDateOnly(new Date()) !== ctx.localDateAtStart) {
    steps.block("local date changed while observing the countdown; result is inconclusive");
  }
  steps.expect(text === expected, `${message}, got "${text}"`);
  return text;
}

export async function switchLeafAwayAndBack(page) {
  // Switch away by activating another real leaf in the main area. The click goes
  // to the leaf's view header, never the content center: main-area empty states
  // place tappable actions (e.g. the quick switcher) exactly at the center, and a
  // center click opens that dialog instead of just activating the leaf.
  const alternate = page.locator(".mod-root .workspace-leaf-content:not([data-type='subscription-calculator-view'])").first();
  if (!(await alternate.isVisible({ timeout: 1500 }).catch(() => false))) {
    throw new ScenarioBlocked("no distinct visible main-area leaf is available for the date refresh check");
  }
  const header = alternate.locator(".view-header");
  if (await header.isVisible().catch(() => false)) await header.click();
  else await alternate.click();
  // A click can be consumed by the leaf's content without activating it. Prove
  // the distinct leaf really became active before triggering the return.
  const awayIsActive = await bounded(
    alternate.evaluate((content) => content.closest(".workspace-leaf")?.classList.contains("mod-active") === true),
    DEFAULT_EVAL_TIMEOUT_MS,
    "alternate active leaf probe"
  );
  if (!awayIsActive) throw new ScenarioBlocked("the distinct visible leaf could not be activated");
  // Return through the plugin's own visible ribbon control: the view sits in a
  // sidebar in this layout, where no view header is displayed, and the command
  // reuses and activates the existing leaf. Then assert the intended active leaf.
  await page.locator('.clickable-icon[aria-label="Open subscriptions"]').click();
  const activeIsView = await bounded(
    page.evaluate(() => {
      const active = document.querySelector(".workspace-leaf.mod-active");
      return !!active && !!active.querySelector(".workspace-leaf-content[data-type='subscription-calculator-view']");
    }),
    DEFAULT_EVAL_TIMEOUT_MS,
    "active leaf probe"
  );
  if (!activeIsView) throw new Error("return did not reactivate the subscriptions view leaf");
}

export const scenario = {
  id: "s5-date-refresh",
  title: "Date change on return refreshes countdowns without spurious writes",
// Abort budget: fixtures, shim install/restore and two leaf switches.
  budgetMs: 120000,
  async run(ctx, s) {
    const { page, fixtures, gate } = ctx;
    const now = new Date();
    ctx.localDateAtStart = localDateOnly(now);
    const tomorrow = localDateOnly(tomorrowOf(now));
    const name = `SMOKE S5 ${ctx.run.id}`;
    await fixtures.ensureViewOpen();
    // Environmental unavailability inside switchLeafAwayAndBack (no distinct leaf,
    // nonactivatable alternate) throws ScenarioBlocked; an execution failure such as
    // a failed ribbon click or an unreactivated return propagates as Failed.
    await s.do("switch to a distinct alternate leaf and return via the plugin ribbon", () => switchLeafAwayAndBack(page));
    await fixtures.addSubscription({ name, price: "1.00", period: "monthly", startDate: tomorrow });
    const before = await readVaultData(ctx.config);
    await gate.install("pass");

    const countdown = () => fixtures.cardLocator(name).locator(".subscription-calculator-next-payment");
    await s.do("countdown shows tomorrow under the real clock", async () => {
      if (localDateOnly(new Date()) !== ctx.localDateAtStart) {
        s.block("local date changed before the baseline countdown check; result is inconclusive");
      }
      await countdown().waitFor({ state: "visible" });
      await assertCountdownObservation(ctx, s, "tomorrow", () => countdown().textContent(), `expected "tomorrow" for a start date of ${tomorrow}`);
    });
    await s.do("inject the controlled test date (reversible Date-only shim)", async () => {
      if (localDateOnly(new Date()) !== ctx.localDateAtStart) {
        s.block("local date changed before injection; countdown result is inconclusive");
      }
      // Installed just past local midnight of the next day; the runner restores and
      // verifies the original Date identity in cleanup, before any other fixture work.
      ctx.dateInjectionUsed = true;
      const injected = tomorrowOf(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 1, 0));
      const installed = await installFixedDate(page, injected.getTime(), ctx.effects);
      if (!installed.ok) {
        s.block(`Date injection unavailable: ${installed.error}`);
      }
    });
    await s.do("switch away from the view and return (real controls)", () => switchLeafAwayAndBack(page));
    await s.do("countdown refreshed to today on the fresh render", async () => {
      for (let i = 0; i < 20; i++) {
        const text = (await countdown().textContent().catch(() => null))?.trim();
        if (text === "today") break;
        await sleep(150);
      }
      await assertCountdownObservation(ctx, s, "today", () => countdown().textContent().catch(() => null), "countdown should read \"today\" after the date change");
    });
    await s.do("date refresh performed no data write", async () => {
      const calls = await gate.calls();
      s.expect(calls === 0, `date refresh must not save (save-gate calls: ${calls})`);
      const after = await readVaultData(ctx.config);
      s.expect(after.hash === before.hash, "data.json bytes must be unchanged by the date refresh");
    });
    await ctx.screenshot("s5-refreshed-countdown");
    await s.do("restore the real Date and re-render", async () => {
      const restored = await restoreRealDate(page, ctx.effects);
      s.expect(restored.ok, `Date restore failed: ${restored.error ?? "unknown error"}`);
      ctx.dateInjectionUsed = false;
      await switchLeafAwayAndBack(page);
      for (let i = 0; i < 20; i++) {
        const text = (await countdown().textContent().catch(() => null))?.trim();
        if (text === "tomorrow") break;
        await sleep(150);
      }
      await assertCountdownObservation(ctx, s, "tomorrow", () => countdown().textContent().catch(() => null), "countdown should return to \"tomorrow\" under the real Date");
    });
  },
};
