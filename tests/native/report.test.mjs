import { describe, expect, it } from "vitest";
import { formatRunHeader } from "./lib/report.mjs";

const makeRun = (overrides = {}) => ({
  id: "report-test",
  verdict: "ERROR",
  config: { vaultName: "test", vaultPath: "C:/test", pluginId: "subscription-calculator" },
  versions: {},
  revision: { revision: null, dirtyFiles: null },
  artifact: { installed: {}, matchesRepoBuild: null },
  window: { line: "not checked" },
  readiness: { line: "not checked" },
  ...overrides,
});

describe("native smoke report probe state", () => {
  it("does not infer a clean tree or artifact mismatch before probes finish", () => {
    const report = formatRunHeader(makeRun());
    expect(report).toContain("revision unavailable (dirty state unknown)");
    expect(report).toContain("artifact comparison unavailable");
    expect(report).not.toContain("clean tree");
    expect(report).not.toContain("differs from repo build");
  });

  it("reports a mismatch only after artifact hashes were compared", () => {
    const report = formatRunHeader(makeRun({
      revision: { revision: "abc123", dirtyFiles: 0 },
      artifact: { installed: { "main.js": "abc" }, matchesRepoBuild: false },
    }));
    expect(report).toContain("**Candidate revision:** abc123 (clean tree)");
    expect(report).toContain("vault install differs from repo build");
  });
});
