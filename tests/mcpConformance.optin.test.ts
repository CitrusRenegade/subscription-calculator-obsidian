/// <reference types="vite/client" />
import { spawn } from "node:child_process";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createAgentOperations } from "../src/agent/operations";
import { startMcpHttpServer } from "../src/mcp/httpServer";
import { storeFixture } from "./helpers/storeFixture";

/**
 * Opt-in: runs the official MCP conformance scenarios that apply to a
 * tools-only server. `npm run test:mcp-conformance` (needs network for npx).
 * The runner cannot send a bearer token, so a local proxy adds it and forwards
 * every other header untouched, including hostile Host and Origin values.
 */

const RUNNER = "@modelcontextprotocol/conformance@0.2.0-alpha.12";
const SCENARIOS = [
  "server-initialize",
  "server-stateless",
  "ping",
  "tools-list",
  "dns-rebinding-protection",
  "http-header-validation",
];
// http-custom-header-server-validation needs tools with x-mcp-header parameters;
// this server has none, so the scenario has nothing to check.
const BASELINE = fileURLToPath(new URL("./mcp-conformance-baseline.yml", import.meta.url));
const TOKEN = "conformance-token-0123456789";

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    resolve(typeof address === "object" && address ? address.port : 0);
  }));
}

/** Async on purpose: the server under test runs in this process and must keep serving. */
function runScenario(args: string[]): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error("Start conformance with npm run test:mcp-conformance.");
    const child = spawn(process.execPath, [
      npm, "exec", "--yes", `--package=${RUNNER}`, "--", "conformance", ...args,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.stderr.on("data", (chunk: string) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

function authProxy(targetPort: number): Server {
  const proxy = createServer((req, res) => {
    // Transparent: the runner addresses the proxy, so its port is swapped for the
    // server's in Host and Origin; any other (hostile) value passes through untouched.
    const address = proxy.address();
    const proxyPort = typeof address === "object" && address ? address.port : 0;
    const retarget = (value: string | undefined) =>
      value?.replace(new RegExp(`:${proxyPort}$`), `:${targetPort}`);
    const headers: IncomingHttpHeaders = {
      ...req.headers,
      host: retarget(req.headers.host),
      ...(req.headers.origin === undefined ? {} : { origin: retarget(req.headers.origin) }),
      authorization: `Bearer ${TOKEN}`,
    };
    const upstream = request({ host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  return proxy;
}

describe.runIf(import.meta.env.MODE === "mcp-conformance")("MCP conformance (official runner)", () => {
  it("passes the protocol scenarios that apply to this server", async () => {
    const f = storeFixture();
    f.data.settings.faviconProvider = "none";
    const server = await startMcpHttpServer({
      port: 0,
      requiresToken: () => true,
      getToken: () => TOKEN,
      ops: createAgentOperations(f.store, f.registry),
      version: "conformance",
    });
    const proxy = authProxy(server.port);
    const proxyPort = await listen(proxy);
    const outputDir = mkdtempSync(path.join(tmpdir(), "mcp-conformance-"));
    try {
      const failures: string[] = [];
      for (const scenario of SCENARIOS) {
        const result = await runScenario(["server", "--url", `http://localhost:${proxyPort}/mcp`,
          "--scenario", scenario, "--expected-failures", BASELINE, "--output-dir", path.join(outputDir, scenario)]);
        process.stdout.write(`\n[${scenario}] exit ${result.status}\n${result.output}`);
        if (result.status !== 0) failures.push(scenario);
      }
      expect(failures, `see ${outputDir}`).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await server.close();
      f.store.dispose();
    }
  }, 900_000);
});
