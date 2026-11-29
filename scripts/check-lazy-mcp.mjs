// Verifies that the production bundle evaluates no part of the MCP server at
// plugin load: Node built-ins (node:http, node:crypto, …) may only be required
// once the opt-in server actually starts on desktop.
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import vm from "node:vm";

const bundlePath = process.argv[2] ?? new URL("../main.js", import.meta.url);
const source = readFileSync(bundlePath, "utf8");

// Any native import() survives into Obsidian's renderer, which cannot resolve Node
// built-ins (with or without the node: prefix) that way; lazy loads must be require().
// A preceding `.`, identifier character or `$` means a member call such as `x.import(`.
if (/(?<![.\w$])import\s*\(/.test(source)) {
  console.error("main.js uses native import(). Obsidian's renderer requires CommonJS loading for lazy modules.");
  process.exit(1);
}

const nodeBuiltins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const required = [];

// Any member of the stubbed `obsidian` module is a constructible no-op.
function stub() {
  const fn = function () {};
  return new Proxy(fn, {
    get: (target, key) => (key === "prototype" ? target.prototype : key === Symbol.toPrimitive ? () => "" : stub()),
    construct: () => stub(),
    apply: () => stub(),
  });
}

function shimRequire(name) {
  required.push(name);
  if (name === "obsidian") return new Proxy({}, { get: () => stub() });
  if (nodeBuiltins.has(name)) return {};
  throw new Error(`Unexpected runtime require: ${name}`);
}

const module = { exports: {} };
const started = performance.now();
vm.runInNewContext(source, {
  module,
  exports: module.exports,
  require: shimRequire,
  console,
  globalThis: {},
  window: {},
  document: {},
  navigator: {},
}, { filename: "main.js" });
const elapsed = performance.now() - started;

const eagerBuiltins = required.filter((name) => nodeBuiltins.has(name));
if (eagerBuiltins.length) {
  console.error(`main.js requires Node built-ins at load time: ${[...new Set(eagerBuiltins)].join(", ")}`);
  console.error("The MCP server must stay behind its lazy, desktop-only import.");
  process.exit(1);
}
if (typeof module.exports.default !== "function" && typeof module.exports !== "function") {
  console.error("main.js did not export the plugin class.");
  process.exit(1);
}
console.log(`main.js: no Node built-ins at load; evaluated in ${elapsed.toFixed(1)} ms.`);
