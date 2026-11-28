import type { CurrencyMeta } from "../types";
import {
  normalizeCurrencyAmountMarker,
  normalizeCurrencyLabel,
  normalizeCurrencyScale,
  normalizeNewCurrencyScale,
  type CustomCurrencyInput,
  type NormalizedCustomCurrencyInput,
} from "../money/currencyValidation";
import { StoreCommandError } from "./subscriptionCommands";

/**
 * Strict custom-currency candidates shared by GUI wrappers, agent commands and
 * dry-run previews. Messages stay user-facing: the currency dialog shows them inline.
 */

const INVALID_DETAILS = "Enter valid custom currency details.";

function isMvpCurrencyScale(value: number): boolean {
  return value === 0 || value === 2;
}

function invalid(field: "label" | "amountMarker" | "scale"): StoreCommandError {
  return new StoreCommandError("VALIDATION_FAILED", INVALID_DETAILS, field);
}

function normalizeLabel(value: unknown): string {
  if (typeof value !== "string") throw invalid("label");
  const label = normalizeCurrencyLabel(value);
  if (!label) throw invalid("label");
  return label;
}

function normalizeMarker(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid("amountMarker");
  const marker = normalizeCurrencyAmountMarker(value);
  if (marker === null) throw invalid("amountMarker");
  return marker;
}

/** A new currency: label, optional marker, whole-number (0) or decimal (2) prices. */
export function buildCurrencyCreateCandidate(input: CustomCurrencyInput): NormalizedCustomCurrencyInput {
  const label = normalizeLabel(input.label);
  const amountMarker = normalizeMarker(input.amountMarker);
  const scale = typeof input.scale === "number" ? normalizeNewCurrencyScale(input.scale) : null;
  if (scale === null) throw invalid("scale");
  return { label, amountMarker, scale };
}

export interface CurrencyUpdatePatch {
  label?: string;
  /** `null` or an empty string removes the marker; omitted keeps it. */
  amountMarker?: string | null;
  scale?: number;
}

/**
 * Partial edit of an existing custom currency. Returns null for a semantic no-op.
 * A used currency keeps its scale; a legacy scale may only be preserved, never chosen.
 */
export function buildCurrencyUpdateCandidate(
  currency: CurrencyMeta,
  patch: CurrencyUpdatePatch,
  used: boolean
): NormalizedCustomCurrencyInput | null {
  const label = patch.label === undefined ? currency.label : normalizeLabel(patch.label);
  const amountMarker = patch.amountMarker === undefined
    ? currency.amountMarker
    : normalizeMarker(patch.amountMarker);
  let scale = currency.scale;
  if (patch.scale !== undefined) {
    const normalized = typeof patch.scale === "number" ? normalizeCurrencyScale(patch.scale) : null;
    if (normalized === null) throw invalid("scale");
    scale = normalized;
  }

  if (used && scale !== currency.scale) {
    throw new StoreCommandError(
      "VALIDATION_FAILED",
      "Price format cannot be changed while this currency is used.",
      "scale"
    );
  }
  const preservesLegacyScale = !isMvpCurrencyScale(currency.scale) && scale === currency.scale;
  if (!preservesLegacyScale && !isMvpCurrencyScale(scale)) {
    throw new StoreCommandError(
      "VALIDATION_FAILED",
      "Price format must use whole numbers or decimals.",
      "scale"
    );
  }

  if (
    label === currency.label &&
    (amountMarker ?? undefined) === (currency.amountMarker ?? undefined) &&
    scale === currency.scale
  ) {
    return null;
  }
  return { label, amountMarker, scale };
}
