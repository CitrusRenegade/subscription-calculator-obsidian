import { SCHEMA_VERSION } from "../constants";
import { StoreCommandError } from "./subscriptionCommands";

/**
 * Stable codes for persisted-data compatibility failures. They extend the store
 * command error union so every existing CLI/UI channel carries them verbatim
 * instead of masking them as ordinary SAVE_FAILED/INTERNAL_ERROR outcomes.
 */
export type StoredDataCompatibilityCode =
  | "DATA_SCHEMA_UNSUPPORTED"
  | "DATA_SCHEMA_INVALID"
  | "DATA_READ_FAILED";

export class StoredDataCompatibilityError extends StoreCommandError {
  /** The future schema version for unsupported data; null when none was readable. */
  readonly observedVersion: number | null;

  constructor(
    code: StoredDataCompatibilityCode,
    message: string,
    observedVersion: number | null = null,
    cause?: unknown
  ) {
    super(code, message, undefined, cause);
    this.name = "StoredDataCompatibilityError";
    this.observedVersion = observedVersion;
  }
}

/**
 * Classification of the raw persisted plugin data, decided BEFORE any
 * reconstruction. Evidence (TEMP/subcalc-43-host-experiment-20261023.md):
 * loadData() resolves null for an absent file, an object for current content,
 * and undefined for malformed JSON or unreadable files; it re-reads the disk on
 * every call. Undefined and rejections are therefore genuine failure signals.
 */
export type StoredDataVerdict =
  | { kind: "fresh" }
  | { kind: "supported"; version: number | null }
  | { kind: "unsupported"; version: number }
  | { kind: "invalid" }
  | { kind: "unreadable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwnSchemaVersion(raw: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(raw, "schemaVersion");
}

/** Pure root/version gate that runs before migratePluginData rebuilds data. */
export function classifyStoredPluginData(value: unknown): StoredDataVerdict {
  if (value === null) return { kind: "fresh" };
  if (value === undefined) return { kind: "unreadable" };
  if (!isRecord(value)) return { kind: "invalid" };
  if (!hasOwnSchemaVersion(value)) {
    // Historical data without an own schemaVersion stays on the legacy path.
    return { kind: "supported", version: null };
  }
  const version = value.schemaVersion;
  if (
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version >= 1
  ) {
    return version <= SCHEMA_VERSION
      ? { kind: "supported", version }
      : { kind: "unsupported", version };
  }
  return { kind: "invalid" };
}

/**
 * Builds the single actionable compatibility error for a blocked verdict, or
 * null when data is usable. The message names the observed schema when safe,
 * the supported ceiling, the exact persisted file, and the recovery path.
 */
export function compatibilityErrorFor(
  verdict: StoredDataVerdict,
  dataPath: string,
  pluginName: string
): StoredDataCompatibilityError | null {
  const recovery = `Update ${pluginName}, or first restore or replace ${dataPath} outside the plugin, then reload it.`;
  switch (verdict.kind) {
    case "fresh":
    case "supported":
      return null;
    case "unsupported":
      return new StoredDataCompatibilityError(
        "DATA_SCHEMA_UNSUPPORTED",
        `${pluginName} found subscription data saved with data schema ${verdict.version}, but this version supports only up to schema ${SCHEMA_VERSION}. ${recovery}`,
        verdict.version
      );
    case "invalid":
      return new StoredDataCompatibilityError(
        "DATA_SCHEMA_INVALID",
        `${pluginName} found invalid subscription data it cannot read safely. ${recovery}`
      );
    case "unreadable":
      return new StoredDataCompatibilityError(
        "DATA_READ_FAILED",
        `${pluginName} could not read or parse ${dataPath}, so nothing will be written over it. ${recovery}`
      );
  }
}
