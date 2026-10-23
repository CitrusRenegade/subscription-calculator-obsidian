import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { closeCdpAttachment, connectSmoke } from "./lib/connect.mjs";

const flushMicrotasks = async () => {
  for (let tick = 0; tick < 5; tick++) await Promise.resolve();
};

describe("bounded CDP disconnect", () => {
  it("reports a timeout and consumes a late rejection", async () => {
    let rejectClose;
    const browser = { close: vi.fn(() => new Promise((_, reject) => { rejectClose = reject; })) };
    await expect(closeCdpAttachment(browser, 15)).resolves.toMatchObject({
      closed: false,
      timedOut: true,
    });
    expect(browser.close).toHaveBeenCalledTimes(1);
    rejectClose(new Error("late close failure"));
    await flushMicrotasks();
  });

  it("returns disconnect timeout state when connector validation fails", async () => {
    let rejectClose;
    const browser = {
      contexts: () => [],
      close: vi.fn(() => new Promise((_, reject) => { rejectClose = reject; })),
    };
    const playwrightModule = { chromium: { connectOverCDP: vi.fn(async () => browser) } };
    let failure;
    try {
      await connectSmoke({
        endpoint: "http://127.0.0.1:1",
        vaultPath: "C:\\test-vault",
        pluginId: "subscription-calculator",
        playwrightModule,
        disconnectTimeoutMs: 15,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure.disconnectStatus).toMatchObject({ closed: false, timedOut: true });
    expect(browser.close).toHaveBeenCalledTimes(1);
    rejectClose(new Error("late close failure"));
    await flushMicrotasks();
  });
});

describe("runner forced exit after report", () => {
  it("writes the report marker before exiting with the decided code", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "subcalc-runner-exit-"));
    const marker = path.join(tempDir, "report-written.txt");
    const runner = fileURLToPath(new URL("./run-native-smoke.mjs", import.meta.url));
    const script = [
      "import { pathToFileURL } from 'node:url';",
      "import { writeFile } from 'node:fs/promises';",
      "const runner = await import(pathToFileURL(process.env.RUNNER_MODULE));",
      "await writeFile(process.env.REPORT_MARKER, 'report written');",
      "await runner.finishProcess(process, 2, true);",
    ].join("\n");
    try {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, RUNNER_MODULE: runner, REPORT_MARKER: marker },
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(2);
      await expect(readFile(marker, "utf8")).resolves.toBe("report written");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
