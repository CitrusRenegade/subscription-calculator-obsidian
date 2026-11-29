/**
 * Device-local MCP settings. Enabled state, port and whether a token is required
 * live in the vault's local storage on this device, so they never sync to other
 * devices and never enter backups; the bearer token lives in Obsidian's secret storage.
 */

export const DEFAULT_MCP_PORT = 27250;
export const MIN_MCP_PORT = 1024;
export const MAX_MCP_PORT = 65535;
export const MCP_SERVER_NAME = "subscriptions-calculator";
export const MCP_SERVER_TITLE = "Subscriptions Calculator";

const STORAGE_KEY = "subscription-calculator-mcp";
const SECRET_PREFIX = "subscription-calculator-mcp-";

export interface McpConfig {
  enabled: boolean;
  port: number;
  /** Off by default: localhost plus Host/Origin checks already refuse web pages. */
  requireToken: boolean;
  /** Random per-vault key naming this vault's token in app-wide secret storage. */
  vaultKey: string;
}

/** The slice of the Obsidian App the MCP settings use. */
export interface McpConfigHost {
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, data: unknown): void;
  secretStorage: {
    getSecret(id: string): string | null;
    setSecret(id: string, secret: string): void;
  };
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A whole port number in the unprivileged range, or null. */
export function parsePort(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= MIN_MCP_PORT && port <= MAX_MCP_PORT ? port : null;
}

function isVaultKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8,32}$/.test(value);
}

/** Reads untrusted local storage into a valid config; a missing vault key is created once. */
export function loadMcpConfig(host: McpConfigHost): McpConfig {
  const raw = host.loadLocalStorage(STORAGE_KEY);
  const record = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  const config: McpConfig = {
    enabled: record.enabled === true,
    port: parsePort(record.port) ?? DEFAULT_MCP_PORT,
    requireToken: record.requireToken === true,
    vaultKey: isVaultKey(record.vaultKey) ? record.vaultKey : hex(randomBytes(8)),
  };
  if (config.vaultKey !== record.vaultKey) saveMcpConfig(host, config);
  return config;
}

export function saveMcpConfig(host: McpConfigHost, config: McpConfig): void {
  host.saveLocalStorage(STORAGE_KEY, {
    enabled: config.enabled,
    port: config.port,
    requireToken: config.requireToken,
    vaultKey: config.vaultKey,
  });
}

export function tokenSecretId(config: McpConfig): string {
  return `${SECRET_PREFIX}${config.vaultKey}`;
}

/** 256 random bits, URL-safe. */
export function generateToken(): string {
  return base64Url(randomBytes(32));
}

export function readToken(host: McpConfigHost, config: McpConfig): string | null {
  const token = host.secretStorage.getSecret(tokenSecretId(config));
  return token && token.length >= 16 ? token : null;
}

export function ensureToken(host: McpConfigHost, config: McpConfig): string {
  return readToken(host, config) ?? regenerateToken(host, config);
}

export function regenerateToken(host: McpConfigHost, config: McpConfig): string {
  const token = generateToken();
  host.secretStorage.setSecret(tokenSecretId(config), token);
  return token;
}

export function mcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}

/** What a "Connect an agent" button copies. */
export interface ConnectionSetup {
  /** A terminal command, or a block to paste into a config file. */
  kind: "command" | "config";
  text: string;
  /** Where a config block goes. */
  target?: string;
}

export interface ConnectionSetups {
  claudeCode: ConnectionSetup;
  codex: ConnectionSetup;
  /** The common `mcpServers` JSON shape understood by most other agents. */
  other: ConnectionSetup;
}

/**
 * Only Claude Code and Codex are curated: their official commands. Codex can only
 * take a token through an environment variable on its command line, so with a
 * token it gets a config block instead. Every other agent gets the common
 * `mcpServers` block. `token` is null when the server does not require one.
 */
export function connectionSetups(url: string, token: string | null): ConnectionSetups {
  const authorization = token === null ? null : `Bearer ${token}`;
  const claudeCode = `claude mcp add --transport http ${MCP_SERVER_NAME} ${url}`;
  return {
    claudeCode: {
      kind: "command",
      text: authorization === null ? claudeCode : `${claudeCode} --header "Authorization: ${authorization}"`,
    },
    codex: authorization === null
      ? { kind: "command", text: `codex mcp add ${MCP_SERVER_NAME} --url ${url}` }
      : {
        kind: "config",
        target: "~/.codex/config.toml",
        // JSON string literals are valid TOML basic strings.
        text: [
          `[mcp_servers.${MCP_SERVER_NAME}]`,
          `url = ${JSON.stringify(url)}`,
          `http_headers = { "Authorization" = ${JSON.stringify(authorization)} }`,
        ].join("\n"),
      },
    other: {
      kind: "config",
      target: "the agent's MCP configuration (mcpServers)",
      text: JSON.stringify({
        mcpServers: {
          [MCP_SERVER_NAME]: {
            type: "http",
            url,
            ...(authorization === null ? {} : { headers: { Authorization: authorization } }),
          },
        },
      }, null, 2),
    },
  };
}
