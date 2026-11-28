import type { SubscriptionStore } from "../data/SubscriptionStore";
import { StoreCommandError, type StoreCommandErrorCode } from "../data/subscriptionCommands";
import type { CurrencyUpdatePatch } from "../data/currencyCommands";
import { systemClock, type Clock } from "../date/Clock";
import { todayLocalDate } from "../date/dateOnly";
import { getNextPaymentDate } from "../date/paymentSchedule";
import { DataBackedCurrencyRegistry, type CurrencyRegistry } from "../money/CurrencyRegistry";
import { getCurrencySelectLabel } from "../money/currencyDisplay";
import { minorToDecimal } from "../money/formatMoney";
import { calculateTotalsByCurrency } from "../money/totals";
import type {
  BillingPeriod,
  CurrencyMeta,
  PluginData,
  SubscriptionCommandResult,
  SubscriptionItem,
  SubscriptionSetCommand,
  SubscriptionStatus,
  SubscriptionViewItem,
} from "../types";

/**
 * Transport-independent agent interface over the store. Inputs use the agent
 * vocabulary (camelCase, `null` clears); outputs are detached public DTOs with
 * exact money. All writes and reads go through the store's queue.
 */

export type AgentErrorCode = StoreCommandErrorCode | "AMBIGUOUS_NAME";

export interface NameMatch {
  id: string;
  name: string;
}

export class AgentError extends Error {
  constructor(
    readonly code: AgentErrorCode,
    message: string,
    readonly field?: string,
    readonly matches?: NameMatch[]
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export interface AgentErrorDetail {
  code: AgentErrorCode;
  message: string;
  field?: string;
  matches?: NameMatch[];
}

export interface ExactAmount {
  decimal: string;
  amountMinor: number;
}

export interface PriceDto extends ExactAmount {
  currencyCode: string;
  scale: number;
}

export interface SubscriptionDto {
  /** Opaque id; null only in a create preview. */
  id: string | null;
  name: string;
  /** Saved status. */
  status: SubscriptionStatus;
  /** Status that counts for totals; differs from `status` during the GUI undo window. */
  effectiveStatus: SubscriptionStatus;
  inDisableGracePeriod: boolean;
  price: PriceDto;
  period: BillingPeriod;
  days: number | null;
  startDate: string | null;
  /** Next charge for an effectively enabled subscription with a start date. */
  nextPaymentDate: string | null;
  url: string | null;
  createdOn: string;
  updatedOn: string;
  disabledOn: string | null;
}

export interface CurrencyDto {
  code: string;
  label: string;
  amountMarker: string | null;
  display: string;
  scale: number;
  source: "builtin" | "custom";
  archived: boolean;
  selectable: boolean;
  isDefault: boolean;
  usedBy: number;
}

export interface CurrencyTotalDto {
  currencyCode: string;
  scale: number;
  perYear: ExactAmount;
  perMonth: ExactAmount;
}

export interface ListSubscriptionsInput {
  status?: SubscriptionStatus;
  currency?: string;
}

export interface GetSubscriptionInput {
  id?: string;
  name?: string;
}

export interface CreateSubscriptionInput {
  name: string;
  price: string;
  currency?: string;
  period?: BillingPeriod;
  days?: number;
  startDate?: string;
  url?: string;
  status?: SubscriptionStatus;
  dryRun?: boolean;
}

export interface UpdateSubscriptionInput {
  id: string;
  name?: string;
  price?: string;
  currency?: string;
  period?: BillingPeriod;
  days?: number;
  /** `null` removes the start date. */
  startDate?: string | null;
  /** `null` removes the URL. */
  url?: string | null;
  status?: SubscriptionStatus;
  dryRun?: boolean;
}

export interface DeleteInput {
  dryRun?: boolean;
}

export interface CreateCurrencyInput {
  label: string;
  amountMarker?: string;
  scale: number;
  dryRun?: boolean;
}

export interface UpdateCurrencyInput {
  code: string;
  label?: string;
  /** `null` removes the marker. */
  amountMarker?: string | null;
  scale?: number;
  dryRun?: boolean;
}

/** Store field names that differ from agent argument names. */
const FIELD_NAMES: Record<string, string | undefined> = {
  "start-date": "startDate",
  changes: undefined,
};

function agentField(field: string | undefined): string | undefined {
  if (field === undefined) return undefined;
  return field in FIELD_NAMES ? FIELD_NAMES[field] : field;
}

/**
 * Maps any failure to a stable, public error. Unknown failures never expose their
 * message; they and persistence failures are logged for diagnosis.
 */
export function toAgentErrorDetail(error: unknown, operation: string): AgentErrorDetail {
  const known = error instanceof AgentError || error instanceof StoreCommandError;
  if (!known || error.code === "INTERNAL_ERROR" || error.code === "SAVE_FAILED") {
    console.error(`Subscription agent operation ${operation} failed:`, error);
  }
  if (!known) {
    return { code: "INTERNAL_ERROR", message: "Unable to complete the subscription operation." };
  }
  const field = agentField(error.field);
  const matches = error instanceof AgentError ? error.matches : undefined;
  return {
    code: error.code,
    message: error.message,
    ...(field ? { field } : {}),
    ...(matches ? { matches } : {}),
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function exactAmount(amountMinor: number, scale: number): string {
  if (
    !Number.isSafeInteger(amountMinor) || amountMinor < 0 ||
    !Number.isInteger(scale) || scale < 0 || scale > 8
  ) {
    throw new AgentError("VALIDATION_FAILED", "Amount cannot be represented safely.", "price");
  }
  return minorToDecimal(amountMinor, scale);
}

function requireScale(registry: CurrencyRegistry, code: string): number {
  const meta = registry.get(code);
  if (!meta) throw new AgentError("VALIDATION_FAILED", "Unknown currency.", "currency");
  return meta.scale;
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function notBlank(value: string, field: string): string {
  if (!value.trim()) throw new AgentError("INVALID_ARGUMENT", `${field} must not be empty.`, field);
  return value;
}

/** Snapshot-backed read registry, so reads see the same settled state as their data. */
function snapshotRegistry(data: PluginData, registry: CurrencyRegistry): {
  registry: DataBackedCurrencyRegistry;
  builtins: CurrencyMeta[];
} {
  const builtins = registry.list().filter((currency) => currency.source === "builtin");
  return {
    builtins,
    registry: new DataBackedCurrencyRegistry(
      () => data.settings.defaultCurrency,
      () => data.customCurrencies,
      builtins
    ),
  };
}

function sortByName<T extends { id: string; name: string }>(items: T[]): T[] {
  return [...items].sort((a, b) =>
    compareText(a.name.toLowerCase(), b.name.toLowerCase()) || compareText(a.id, b.id)
  );
}

export function createAgentOperations(
  store: SubscriptionStore,
  registry: CurrencyRegistry,
  clock: Clock = systemClock
) {
  function subscriptionDto(
    item: SubscriptionItem,
    scale: number,
    id: string | null,
    effectiveStatus: SubscriptionStatus,
    pending: boolean
  ): SubscriptionDto {
    const nextPaymentDate = effectiveStatus === "enabled"
      ? getNextPaymentDate(item.startDate, item.billingPeriod, todayLocalDate(clock), item.customBillingPeriodDays)
      : null;
    return {
      id,
      name: item.name,
      status: item.status,
      effectiveStatus,
      inDisableGracePeriod: pending,
      price: {
        decimal: exactAmount(item.price.amountMinor, scale),
        amountMinor: item.price.amountMinor,
        currencyCode: item.price.currencyCode,
        scale,
      },
      period: item.billingPeriod,
      days: item.customBillingPeriodDays ?? null,
      startDate: item.startDate ?? null,
      nextPaymentDate,
      url: item.serviceUrl ?? null,
      createdOn: item.createdOn,
      updatedOn: item.updatedOn,
      disabledOn: item.disabledOn ?? null,
    };
  }

  function viewItemDto(item: SubscriptionViewItem, scale: number): SubscriptionDto {
    return subscriptionDto(item, scale, item.id, item.effectiveStatus, item.inDisableGracePeriod);
  }

  function resultDto(result: SubscriptionCommandResult): SubscriptionDto {
    return subscriptionDto(result.item, result.currencyScale, result.id, result.effectiveStatus, result.statusPending);
  }

  /** The record before an edit, with the status fields it had at that point. */
  function previousDto(result: SubscriptionCommandResult): SubscriptionDto | null {
    const previous = result.previousItem;
    if (!previous) return null;
    const scale = registry.get(previous.price.currencyCode)?.scale ?? result.currencyScale;
    return subscriptionDto(previous, scale, previous.id, previous.status, false);
  }

  function currencyDto(currency: CurrencyMeta, defaultCode: string, usedBy: number): CurrencyDto {
    return {
      code: currency.code,
      label: currency.label,
      amountMarker: currency.amountMarker ?? null,
      display: getCurrencySelectLabel(currency),
      scale: currency.scale,
      source: currency.source,
      archived: currency.isArchived === true,
      selectable: currency.isArchived !== true,
      isDefault: normalizeCode(currency.code) === normalizeCode(defaultCode),
      usedBy,
    };
  }

  async function usage(): Promise<{ defaultCode: string; counts: Map<string, number> }> {
    const snapshot = await store.readSnapshot();
    const counts = new Map<string, number>();
    for (const item of snapshot.data.subscriptions) {
      const code = normalizeCode(item.price.currencyCode);
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    return { defaultCode: snapshot.data.settings.defaultCurrency, counts };
  }

  return {
    async listSubscriptions(input: ListSubscriptionsInput = {}): Promise<{ subscriptions: SubscriptionDto[]; count: number }> {
      const snapshot = await store.readSnapshot();
      const { registry: reads } = snapshotRegistry(snapshot.data, registry);
      if (input.currency !== undefined && !reads.get(input.currency)) {
        throw new AgentError("INVALID_ARGUMENT", "Unknown currency.", "currency");
      }
      const currency = input.currency === undefined ? undefined : normalizeCode(input.currency);
      const subscriptions = sortByName(snapshot.subscriptions)
        .filter((item) =>
          (!input.status || item.effectiveStatus === input.status) &&
          (!currency || normalizeCode(item.price.currencyCode) === currency))
        .map((item) => viewItemDto(item, requireScale(reads, item.price.currencyCode)));
      return { subscriptions, count: subscriptions.length };
    },

    async getSubscription(input: GetSubscriptionInput): Promise<{ subscription: SubscriptionDto }> {
      if ((input.id === undefined) === (input.name === undefined)) {
        throw new AgentError("INVALID_ARGUMENT", "Specify either id or name.");
      }
      const snapshot = await store.readSnapshot();
      const { registry: reads } = snapshotRegistry(snapshot.data, registry);
      const wanted = input.name?.trim().toLowerCase();
      const matches = sortByName(snapshot.subscriptions).filter((item) =>
        input.id !== undefined ? item.id === input.id : item.name.toLowerCase() === wanted
      );
      if (!matches.length) {
        throw new AgentError("NOT_FOUND", "Subscription not found.", input.id !== undefined ? "id" : "name");
      }
      if (matches.length > 1) {
        throw new AgentError("AMBIGUOUS_NAME", "Several subscriptions have this name. Specify id.", "name",
          matches.map(({ id, name }) => ({ id, name })));
      }
      const item = matches[0];
      return { subscription: viewItemDto(item, requireScale(reads, item.price.currencyCode)) };
    },

    async createSubscription(input: CreateSubscriptionInput): Promise<{
      subscription: SubscriptionDto; changed: boolean; dryRun: boolean;
    }> {
      const result = await store.createSubscription({
        name: input.name,
        priceText: input.price,
        ...(input.currency !== undefined ? { currencyCode: input.currency } : {}),
        ...(input.period !== undefined ? { billingPeriod: input.period } : {}),
        ...(input.days !== undefined ? { customBillingPeriodDays: input.days } : {}),
        ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
        ...(input.url !== undefined ? { serviceUrl: notBlank(input.url, "url") } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      }, { dryRun: input.dryRun === true });
      return { subscription: resultDto(result), changed: result.changed, dryRun: result.dryRun };
    },

    async updateSubscription(input: UpdateSubscriptionInput): Promise<{
      subscription: SubscriptionDto; previous: SubscriptionDto | null; changed: boolean; dryRun: boolean;
    }> {
      const changes: SubscriptionSetCommand = {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.price !== undefined ? { priceText: input.price } : {}),
        ...(input.currency !== undefined ? { currencyCode: input.currency } : {}),
        ...(input.period !== undefined ? { billingPeriod: input.period } : {}),
        ...(input.days !== undefined ? { customBillingPeriodDays: input.days } : {}),
        ...(input.startDate === null ? { clearStartDate: true } : {}),
        ...(typeof input.startDate === "string" ? { startDate: input.startDate } : {}),
        ...(input.url === null ? { clearServiceUrl: true } : {}),
        ...(typeof input.url === "string" ? { serviceUrl: notBlank(input.url, "url") } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      };
      const result = await store.setSubscription(input.id, changes, { dryRun: input.dryRun === true });
      return {
        subscription: resultDto(result),
        previous: previousDto(result),
        changed: result.changed,
        dryRun: result.dryRun,
      };
    },

    async deleteSubscription(id: string, input: DeleteInput = {}): Promise<{
      deleted: SubscriptionDto; dryRun: boolean;
    }> {
      const result = await store.deleteSubscriptionCommand(id, { dryRun: input.dryRun === true });
      return { deleted: resultDto(result), dryRun: result.dryRun };
    },

    async getSpendingSummary(): Promise<{ totals: CurrencyTotalDto[]; enabledCount: number }> {
      const snapshot = await store.readSnapshot();
      const { registry: reads } = snapshotRegistry(snapshot.data, registry);
      const enabled = snapshot.subscriptions.filter((item) => item.effectiveStatus === "enabled");
      const totals = calculateTotalsByCurrency(enabled)
        .sort((a, b) => compareText(a.currencyCode, b.currencyCode))
        .map((total) => {
          if (
            !Number.isSafeInteger(total.perYearMinor) || total.perYearMinor < 0 ||
            !Number.isSafeInteger(total.perMonthMinor)
          ) {
            throw new AgentError("VALIDATION_FAILED", "Summary exceeds the safe amount range.", "price");
          }
          const scale = requireScale(reads, total.currencyCode);
          return {
            currencyCode: total.currencyCode,
            scale,
            perYear: { decimal: exactAmount(total.perYearMinor, scale), amountMinor: total.perYearMinor },
            perMonth: { decimal: exactAmount(total.perMonthMinor, scale), amountMinor: total.perMonthMinor },
          };
        });
      return { totals, enabledCount: enabled.length };
    },

    async listCurrencies(): Promise<{ defaultCurrency: string; currencies: CurrencyDto[] }> {
      const snapshot = await store.readSnapshot();
      const { builtins } = snapshotRegistry(snapshot.data, registry);
      const counts = new Map<string, number>();
      for (const item of snapshot.data.subscriptions) {
        const code = normalizeCode(item.price.currencyCode);
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      const defaultCode = snapshot.data.settings.defaultCurrency;
      const currencies = [...builtins, ...snapshot.data.customCurrencies]
        .sort((a, b) => compareText(a.code, b.code))
        .map((currency) => currencyDto(currency, defaultCode, counts.get(normalizeCode(currency.code)) ?? 0));
      return { defaultCurrency: defaultCode, currencies };
    },

    async createCustomCurrency(input: CreateCurrencyInput): Promise<{
      currency: Omit<CurrencyDto, "code"> & { code: string | null }; changed: boolean; dryRun: boolean;
    }> {
      const result = await store.createCustomCurrencyCommand({
        label: input.label,
        ...(input.amountMarker !== undefined ? { amountMarker: input.amountMarker } : {}),
        scale: input.scale,
      }, { dryRun: input.dryRun === true });
      const { defaultCode } = await usage();
      return {
        currency: { ...currencyDto(result.currency, defaultCode, 0), code: result.code },
        changed: result.changed,
        dryRun: result.dryRun,
      };
    },

    async updateCustomCurrency(input: UpdateCurrencyInput): Promise<{
      currency: CurrencyDto; previous: CurrencyDto | null; changed: boolean; dryRun: boolean;
    }> {
      const patch: CurrencyUpdatePatch = {
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.amountMarker !== undefined ? { amountMarker: input.amountMarker } : {}),
        ...(input.scale !== undefined ? { scale: input.scale } : {}),
      };
      if (!Object.keys(patch).length) {
        throw new AgentError("INVALID_ARGUMENT", "Provide at least one change.");
      }
      const result = await store.updateCustomCurrencyCommand(input.code, patch, { dryRun: input.dryRun === true });
      const { defaultCode, counts } = await usage();
      const usedBy = counts.get(normalizeCode(result.currency.code)) ?? 0;
      return {
        currency: currencyDto(result.currency, defaultCode, usedBy),
        previous: result.previous ? currencyDto(result.previous, defaultCode, usedBy) : null,
        changed: result.changed,
        dryRun: result.dryRun,
      };
    },

    async deleteCustomCurrency(code: string, input: DeleteInput = {}): Promise<{
      outcome: "deleted" | "archived"; currency: CurrencyDto; defaultCurrency: string; dryRun: boolean;
    }> {
      const result = await store.deleteCustomCurrencyCommand(code, { dryRun: input.dryRun === true });
      const { counts } = await usage();
      // The currency as it was before removal; `outcome` says what happened to it.
      const usedBy = counts.get(normalizeCode(result.currency.code)) ?? 0;
      return {
        outcome: result.outcome,
        currency: currencyDto(result.currency, result.defaultCurrency, usedBy),
        defaultCurrency: result.defaultCurrency,
        dryRun: result.dryRun,
      };
    },
  };
}

export type AgentOperations = ReturnType<typeof createAgentOperations>;
