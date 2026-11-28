import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { toAgentErrorDetail, type AgentOperations } from "../agent/operations";
import { MAX_CUSTOM_BILLING_PERIOD_DAYS } from "../constants";

/**
 * MCP tool definitions over the agent operations. Descriptions are written for
 * agents that discover tools by search: each says what it does, what it returns
 * and what it never does.
 */

export const SERVER_INSTRUCTIONS = [
  "Manage recurring subscriptions and custom currencies stored in the user's Obsidian vault (Subscription Calculator plugin).",
  "Amounts are exact decimal strings in each subscription's own currency; totals are per currency and are never converted between currencies.",
  "Subscription ids are opaque: copy them exactly from list_subscriptions or get_subscription. Use currency codes from list_currencies.",
  "Every write tool accepts dryRun: true to validate and preview the result without saving anything.",
  "Deleting a subscription is permanent; delete_subscription returns the removed record so it can be recreated with a new id.",
].join(" ");

const READ: ToolAnnotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
const CREATE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const CHANGE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const dryRun = z.boolean().optional()
  .describe("true validates and returns the would-be result without saving.");
const status = z.enum(["enabled", "disabled"])
  .describe("enabled counts toward totals; disabled pauses or cancels it without deleting it.");
const price = z.union([z.string(), z.number()])
  .describe("Exact price per billing period, e.g. \"12.99\". The currency decides allowed decimals.");
const period = z.enum(["weekly", "monthly", "quarterly", "yearly", "custom"])
  .describe("Billing period; custom requires days.");
const days = z.number().int().min(1).max(MAX_CUSTOM_BILLING_PERIOD_DAYS)
  .describe("Days between payments; only for period custom.");
const date = z.string().describe("Local date YYYY-MM-DD.");
const id = z.string().min(1).describe("Exact subscription id from list_subscriptions.");
const currencyCode = z.string().min(1).describe("Currency code from list_currencies, e.g. USD.");
const customCode = z.string().min(1).describe("Custom currency code from list_currencies, e.g. CUSTOM_1A2B3C4D.");
const label = z.string().describe("Short currency label, 1-8 characters; stored in upper case.");
const amountMarker = z.string().describe("Optional symbol shown next to amounts, up to 6 characters.");
const scale = z.union([z.literal(0), z.literal(2)])
  .describe("0 for whole-number prices, 2 for prices with cents.");

function priceText(value: string | number | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

async function respond(operation: string, run: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const data = await run();
    return {
      content: [{ type: "text", text: JSON.stringify(data) }],
      structuredContent: data,
    };
  } catch (error) {
    const detail = { error: toAgentErrorDetail(error, operation) };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(detail) }],
      structuredContent: detail,
    };
  }
}

export function registerSubscriptionTools(server: McpServer, ops: AgentOperations): void {
  server.registerTool("list_subscriptions", {
    title: "List subscriptions",
    description: "List the user's recurring subscriptions with exact prices, billing periods, status and next payment dates. Optionally filter by effective status or currency.",
    inputSchema: z.strictObject({
      status: status.optional().describe("Only subscriptions with this effective status."),
      currency: currencyCode.optional().describe("Only subscriptions in this currency code."),
    }),
    annotations: READ,
  }, (args) => respond("list_subscriptions", () => ops.listSubscriptions(args)));

  server.registerTool("get_subscription", {
    title: "Get subscription",
    description: "Get one subscription by exact id or by exact case-insensitive name. Repeated names return AMBIGUOUS_NAME with candidate ids.",
    inputSchema: z.strictObject({
      id: id.optional(),
      name: z.string().min(1).optional().describe("Exact subscription name, case-insensitive."),
    }),
    annotations: READ,
  }, (args) => respond("get_subscription", () => ops.getSubscription(args)));

  server.registerTool("create_subscription", {
    title: "Create subscription",
    description: "Add a recurring subscription. Defaults: the default currency, monthly, enabled. A URL may start a background favicon fetch when icon downloads are enabled.",
    inputSchema: z.strictObject({
      name: z.string().describe("Service name."),
      price,
      currency: currencyCode.optional(),
      period: period.optional(),
      days: days.optional(),
      startDate: date.optional().describe("First payment date YYYY-MM-DD; enables next-payment tracking."),
      url: z.string().optional().describe("Service website, e.g. netflix.com."),
      status: status.optional(),
      dryRun,
    }),
    annotations: CREATE,
  }, (args) => respond("create_subscription", () => ops.createSubscription({ ...args, price: priceText(args.price)! })));

  server.registerTool("update_subscription", {
    title: "Update subscription",
    description: "Change provided fields of one subscription; omitted fields stay. Use status to enable, disable, pause or resume it. null clears startDate or url. Changing currency requires price. Returns the record before and after.",
    inputSchema: z.strictObject({
      id,
      name: z.string().optional(),
      price: price.optional(),
      currency: currencyCode.optional(),
      period: period.optional(),
      days: days.optional(),
      startDate: date.nullable().optional().describe("New first payment date YYYY-MM-DD, or null to remove it."),
      url: z.string().nullable().optional().describe("New service website, or null to remove it."),
      status: status.optional(),
      dryRun,
    }),
    annotations: CHANGE,
  }, (args) => respond("update_subscription", () => ops.updateSubscription({ ...args, price: priceText(args.price) })));

  server.registerTool("delete_subscription", {
    title: "Delete subscription",
    description: "Permanently delete one subscription. There is no undo; prefer update_subscription with status disabled to pause it. Returns the deleted record.",
    inputSchema: z.strictObject({ id, dryRun }),
    annotations: CHANGE,
  }, ({ id: subscriptionId, dryRun: preview }) =>
    respond("delete_subscription", () => ops.deleteSubscription(subscriptionId, { dryRun: preview })));

  server.registerTool("get_spending_summary", {
    title: "Get spending summary",
    description: "Total yearly and average monthly cost of enabled subscriptions, one total per currency, never converted between currencies.",
    inputSchema: z.strictObject({}),
    annotations: READ,
  }, () => respond("get_spending_summary", () => ops.getSpendingSummary()));

  server.registerTool("list_currencies", {
    title: "List currencies",
    description: "List built-in and custom currency codes with labels, decimal scale, default and archived state, and how many subscriptions use each.",
    inputSchema: z.strictObject({}),
    annotations: READ,
  }, () => respond("list_currencies", () => ops.listCurrencies()));

  server.registerTool("create_custom_currency", {
    title: "Create custom currency",
    description: "Add a custom currency, such as points, credits or tokens. Returns its generated code.",
    inputSchema: z.strictObject({ label, amountMarker: amountMarker.optional(), scale, dryRun }),
    annotations: CREATE,
  }, (args) => respond("create_custom_currency", () => ops.createCustomCurrency(args)));

  server.registerTool("update_custom_currency", {
    title: "Update custom currency",
    description: "Change a custom currency's label, marker or scale. The scale cannot change while subscriptions use it. null removes the marker. Built-in currencies cannot be changed.",
    inputSchema: z.strictObject({
      code: customCode,
      label: label.optional(),
      amountMarker: amountMarker.nullable().optional(),
      scale: scale.optional(),
      dryRun,
    }),
    annotations: CHANGE,
  }, (args) => respond("update_custom_currency", () => ops.updateCustomCurrency(args)));

  server.registerTool("delete_custom_currency", {
    title: "Delete custom currency",
    description: "Remove a custom currency. An unused one is deleted; one used by subscriptions is archived so their amounts are kept. Reports which happened.",
    inputSchema: z.strictObject({ code: customCode, dryRun }),
    annotations: CHANGE,
  }, ({ code, dryRun: preview }) =>
    respond("delete_custom_currency", () => ops.deleteCustomCurrency(code, { dryRun: preview })));
}
