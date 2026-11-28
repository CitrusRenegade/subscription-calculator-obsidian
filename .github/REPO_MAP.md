# Repository Map

```text
src/
├── main.ts                         Plugin entry point and lifecycle
├── types.ts                        Shared domain and data types
├── constants.ts                    Shared constants
├── agent/operations.ts             Transport-independent agent operations, public DTOs and error mapping
├── data/
│   ├── SubscriptionStore.ts        Subscription state and business logic
│   ├── subscriptionCommands.ts     Strict candidates shared by writes and previews
│   ├── currencyCommands.ts         Strict custom-currency candidates shared by GUI and agents
│   ├── backup.ts                   Restorable backup serialization and restore
│   ├── defaultData.ts              Default plugin data and settings
│   └── migrations.ts               Persisted data migrations
├── date/
│   ├── Clock.ts                    Injectable clock abstraction
│   ├── dateOnly.ts                 Local date-only helpers
│   └── paymentSchedule.ts          Next-payment calculations
├── icons/
│   ├── IconService.ts              Favicon cache and refresh logic
│   ├── currencyIcon.ts             Currency fallback icons
│   ├── faviconProviders.ts         Favicon provider URLs
│   └── url.ts                      URL normalization helpers
├── mcp/
│   ├── config.ts                   Device-local enabled/port, secret-storage token, connection commands
│   ├── McpServerController.ts      Server lifecycle, lazy desktop-only load, port retries, unload
│   ├── httpServer.ts               Lazy: node:http, Host/Origin/token checks, SDK handler
│   └── tools.ts                    Lazy: MCP tool definitions and schemas
├── money/
│   ├── CurrencyRegistry.ts         Currency lookup registry
│   ├── currencies.ts               Built-in currencies
│   ├── formatMoney.ts              Money formatting
│   ├── parseMoneyInput.ts          Money input parsing
│   └── totals.ts                   Subscription total calculations
├── settings/
│   ├── SubscriptionSettingTab.ts   Native settings and currency list
│   ├── mcpSettings.ts              AI agents (MCP) settings group
│   └── CustomCurrencyModal.ts      Shared currency editor and removal confirmation
└── ui/
    ├── AddSubscriptionModal.ts     Add-subscription dialog
    ├── EditSubscriptionModal.ts    Edit-subscription dialog
    ├── SubscriptionsView.ts        Main subscriptions view
    ├── subscriptionSort.ts         Subscription sorting
    └── components/
        ├── AddSubscriptionCard.ts
        ├── SubscriptionDetailsFields.ts  Shared Add/Edit draft and detail controls
        ├── SubscriptionIcon.ts        Shared card, table and form icon rendering
        ├── FormFieldFeedback.ts       Accessible labels and inline validation
        ├── UnsavedChangesModal.ts     Shared form operations, busy state and dirty-form dismissal
        ├── openModalInDocument.ts     Source-window dialogs and duplicate-open guard
        ├── FormControls.ts
        ├── SubscriptionCard.ts
        ├── SubscriptionSummaryTable.ts
        └── SummaryHeader.ts

tests/                              Unit and integration tests across store, UI, lifecycle, migrations, icons, styling, and build support
```

## `src/data/SubscriptionStore.ts`

This is the main complexity hotspot. A subscription can be effectively disabled during
the 1.5-second grace period while its persisted `status` is still enabled. Use the
store's view/query methods instead of reading or mutating `PluginData.subscriptions`
from UI code.

## Agent interface (MCP)

`src/agent/operations.ts` maps agent inputs to store commands and builds public DTOs; it knows nothing of MCP. `src/mcp/tools.ts` and `src/mcp/httpServer.ts` are reached only through the dynamic import in `McpServerController` under `Platform.isDesktop`; never import them statically, or `npm run check` (`lint:lazy-mcp`) fails. Strict candidates belong in `src/data/subscriptionCommands.ts` and `src/data/currencyCommands.ts`; `SubscriptionStore` owns queued writes, rollback, status intents and dry-run. Local root `DECISIONS.md`, section Agent interface (MCP), records the purpose, rationale and durable interface choices.

Keep consequential code or architecture choices and their evidenced reasons in local root `DECISIONS.md`. Prefer durable intent and behavior over inventories of current flags, fields or error codes. Do not record work progress, file moves or check results there.

## `src/data/migrations.ts`

Saved plugin data is treated as untrusted input and rebuilt into a valid current shape.
Any persisted field change must also be reflected in `types.ts` and `defaultData.ts`.

## `src/date/paymentSchedule.ts`

Monthly and yearly recurrence uses the original start-date anchor. End-of-month
clamping must not turn into drift across later payments.

## `src/ui/components/SubscriptionCard.ts`

Responsive measurement uses `ResizeObserver` and animation frames. Keep DOM operations
compatible with Obsidian popout windows (`window.*` and cross-window-safe element
checks).

## `src/icons/IconService.ts`

The service updates both `PluginData.iconCache` and the subscription's `icon.cacheKey`.
Clearing or replacing an icon must keep those two sides consistent.

## `tests/`

Tests cover calculation, store and migration behavior, plugin lifecycle, settings, dialogs, cards, icons, styling, backup, and build support. Check the current `tests/*.test.ts` files for exact coverage; Obsidian visual behavior still needs a configured live test vault.

`src/ui/components/UnsavedChangesModal.ts` owns shared operation/busy state and dirty-form dismissal for Add, Edit and custom-currency dialogs.

`tests/mcp*.test.ts` run the real server on an ephemeral port with the official MCP client; `npm run test:mcp-conformance` runs the official conformance scenarios that apply to a tools-only server (opt-in, needs network).

`tests/native/` runs real-Obsidian checks via `npm run smoke:native`, separately from `npm run check`. Setup and recovery: `tests/README.md`.
