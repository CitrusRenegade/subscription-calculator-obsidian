import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readVaultData, waitForKnownSaveData, waitForVaultData } from "./lib/probes.mjs";

// Regression for the issue-43 S6 observation contract: a read overlapping a
// known UI save can observe the host's truncate-then-write window as an empty
// or partial file. The known-save wait must resample such transient
// SyntaxError reads and still require a complete parseable snapshot with the
// expected value, while persistent malformed files, unmet values and
// non-SyntaxError read errors stay failures.

const tempRoots = [];

afterEach(async () => {
  while (tempRoots.length) {
    await rm(tempRoots.pop(), { recursive: true, force: true });
  }
});

const validData = (showDisabled) => JSON.stringify({ schemaVersion: 5, settings: { showDisabled } });

async function makeFakeVault() {
  const vaultPath = await mkdtemp(path.join(tmpdir(), "subcalc-known-save-"));
  tempRoots.push(vaultPath);
  const dataJson = path.join(vaultPath, ".obsidian", "plugins", "subscription-calculator", "data.json");
  await mkdir(path.dirname(dataJson), { recursive: true });
  await writeFile(dataJson, validData(true));
  return { vaultPath, dataJson, config: { vaultPath, pluginId: "subscription-calculator" } };
}

const isFlipped = (data) => data.settings.showDisabled === false;

describe("known-save observation contract on a real file", () => {
  it("resamples a truncate-window read and requires the completed expected value", async () => {
    const { config, dataJson } = await makeFakeVault();
    const writer = await open(dataJson, "w");
    try {
      const settle = (async () => {
        await sleep(400);
        await writer.writeFile(validData(false));
        await writer.close();
      })();
      const settled = await waitForKnownSaveData(config, isFlipped, 8000, "showDisabled=false");
      expect(settled.data.settings.showDisabled).toBe(false);
      await settle;
    } catch (error) {
      await writer.close().catch(() => {});
      throw error;
    }
  });

  it("keeps the strict wait failing on the same transient truncate window", async () => {
    const { config, dataJson } = await makeFakeVault();
    const writer = await open(dataJson, "w");
    try {
      await expect(waitForVaultData(config, isFlipped, 8000, "showDisabled=false")).rejects.toThrow(
        /Unexpected end of JSON input/
      );
    } finally {
      await writer.writeFile(validData(false)).catch(() => {});
      await writer.close().catch(() => {});
    }
  });

  it("fails with unreadable evidence when the file stays malformed", async () => {
    const { config, dataJson } = await makeFakeVault();
    await writeFile(dataJson, '{"schemaVersion":5,"settings":');
    await expect(waitForKnownSaveData(config, isFlipped, 400, "showDisabled=false")).rejects.toThrow(
      /stayed unreadable \(Unexpected end of JSON input\) while waiting for showDisabled=false/
    );
  });

  it("fails with the deadline evidence when a valid file never shows the value", async () => {
    const { config } = await makeFakeVault();
    await expect(waitForKnownSaveData(config, isFlipped, 400, "showDisabled=false")).rejects.toThrow(
      /did not show showDisabled=false within 400ms/
    );
  });

  it("keeps non-SyntaxError read errors strict instead of resampling them", async () => {
    const { config, dataJson } = await makeFakeVault();
    await rm(dataJson);
    await mkdir(dataJson);
    await expect(waitForKnownSaveData(config, isFlipped, 8000, "showDisabled=false")).rejects.toThrow(/EISDIR/);
    await expect(readVaultData(config, "integrity")).rejects.toThrow(/EISDIR/);
  });
});
