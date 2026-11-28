/**
 * Device-local MCP settings. Enabled state and port live in the vault's local
 * storage on this device, so they never sync to other devices and never enter
 * backups; the bearer token lives in Obsidian's secret storage.
 */

export const DEFAULT_MCP_PORT = 27250;
export const MIN_MCP_PORT = 1024;
export const MAX_MCP_PORT = 65535;
export const MCP_SERVER_NAME = "subscriptions";
export const MCP_TOKEN_ENV = "SUBSCRIPTIONS_MCP_TOKEN";

const STORAGE_KEY = "subscription-calculator-mcp";
const SECRET_PREFIX = "subscription-calculator-mcp-";

export interface McpConfig {
  enabled: boolean;
  port: number;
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
    vaultKey: isVaultKey(record.vaultKey) ? record.vaultKey : hex(randomBytes(8)),
  };
  if (config.vaultKey !== record.vaultKey) saveMcpConfig(host, config);
  return config;
}

export function saveMcpConfig(host: McpConfigHost, config: McpConfig): void {
  host.saveLocalStorage(STORAGE_KEY, { enabled: config.enabled, port: config.port, vaultKey: config.vaultKey });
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

export interface ConnectionCommands {
  claudeCode: string;
  codex: string;
  pi: string;
}

/**
 * Commands that register this server with each agent. Claude Code stores the
 * header value in its config; Codex and pi read the token from an environment
 * variable at start-up.
 */
export function connectionCommands(url: string, token: string): ConnectionCommands {
  return {
    claudeCode: `claude mcp add --transport http ${MCP_SERVER_NAME} ${url} --header "Authorization: Bearer ${token}"`,
    codex: `codex mcp add ${MCP_SERVER_NAME} --url ${url} --bearer-token-env-var ${MCP_TOKEN_ENV}`,
    pi: `pi mcp add ${MCP_SERVER_NAME} --url ${url} --bearer-token-env-var ${MCP_TOKEN_ENV}`,
  };
}
