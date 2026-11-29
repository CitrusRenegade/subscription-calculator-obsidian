# Subscription Calculator

![Subscription Calculator for Obsidian](.github/assets/subscription-calculator-banner.jpg)

*See what your subscriptions really cost — without leaving Obsidian.*

Subscription Calculator gives you one clear place to track recurring payments, check upcoming charges, and understand your monthly and yearly spending.

## Made for your vault

Your subscription data stays in Obsidian without dependencies. You do not need a separate service, one note per subscription, Dataview, Bases, or frontmatter.

Tracking and calculations work offline. Website **icons** are **cached locally**, with no network requests during normal viewing. Fetching icons uses Google S2 and sends the service's domain; you can disable fetching in the plugin settings.

## Your subscriptions at a glance

- See the **total cost per year** and the **average per month**.
- **See upcoming** renewals when a start date is set.
- Add a service URL for its **favicon**.
- **Pause a subscription** without deleting it or including it in your totals.
- Keep different currencies separate, with no misleading conversions.
- Update the price, currency, or billing period directly from the subscription card.

**Sort by:**
  - Name
  - Status
  - Next payment

Choose from weekly, monthly, quarterly, yearly, or custom billing periods.


## Installation and usage

0. Install [**Subscription Calculator**](https://community.obsidian.md/plugins/subscription-calculator) from Obsidian Community plugins.
1. Open **Subscriptions** from the ribbon or run **Open subscriptions** from the command palette.
2. Select **Add subscription** and enter its name, price, currency, and billing period.
3. Optionally add a start date for next-payment tracking or a service URL, then select **Add**.

Your totals and next payment dates update automatically. Use the switch on a subscription card to include or exclude it from your active spending. Open the edit menu whenever you want to change its details or use an emoji instead of the website icon.

Choose whether to open subscriptions in the **right sidebar** or a **main tab** in the plugin settings.

## Currencies

USD, EUR, GBP, CHF, RUB, and JPY are included. Add your own currencies in the plugin settings under **Custom currencies**, with a custom label, amount marker, and whole-number or decimal prices. You can also track points, credits, or tokens.

Each currency has its own totals, with no automatic conversion.

## Backup and restore

Use **Backup and restore** in the plugin settings to export or restore subscriptions, settings, and custom currencies as JSON. **Restoring a backup replaces your current data; it does not merge records.** Cached website icons are excluded from backups.

## AI agents (MCP)

Let Claude Code, Codex, or another AI agent manage your subscriptions through the [Model Context Protocol](https://modelcontextprotocol.io). Agents can list subscriptions, check your spending, add, edit, pause, or delete subscriptions, and manage custom currencies. They cannot change plugin settings or restore backups.

1. Open the plugin settings and turn on **Enable MCP server** under **AI agents (MCP)**.
2. Under **Connect an agent**, copy the setup for your agent: a command for **Claude Code** or **Codex**, or a config block for **Other agents**.
3. Run the command in a terminal, or paste the block into your agent's MCP configuration.

```sh
claude mcp add --transport http subscriptions-calculator http://127.0.0.1:27250/mcp
codex mcp add subscriptions-calculator --url http://127.0.0.1:27250/mcp
```

Other agents use this block in their MCP configuration. If your agent uses a different format, enter the server URL in its MCP settings instead.

```json
{
    "mcpServers": {
        "subscriptions-calculator": {
            "type": "http",
            "url": "http://127.0.0.1:27250/mcp"
        }
    }
}
```

Agents can preview any change with `dryRun` before saving it. **Deleting a subscription is permanent**; to stop counting it, ask the agent to pause it instead. Totals stay separate per currency, with no conversion.

**Access token:** turn on **Require access token** to make agents send a token. The copied setups then include it: Claude Code as a header, Codex and other agents as a config block (for Codex, in `~/.codex/config.toml`). Use **Regenerate token** to revoke access for all connected agents.

**Privacy and security:** the server is off by default and available on desktop only. When enabled, it runs only while Obsidian is open and listens on your computer only (`127.0.0.1`); web pages in your browser are always refused. Without a token, any program on this computer can use it. A token also protects against other users of the same computer and against a port you forward by accident. The server makes no outgoing connections; as in the app, adding a service URL can fetch its icon when icon downloads are enabled. The token is kept in Obsidian's secret storage, and the server settings are saved on this device only, so they are not synced or included in backups. Copied setups store the token in your agent's configuration.

## Alternatives

Options for tracking subscriptions in Obsidian are limited in convenience, and most options are not quite about subscription tracking: they lean toward finance history, spread subscription data across many files, or live in external spreadsheets. That gap led to this plugin. Here is what I found.

**[fkonovalov/obsidian-subscription-tracker](https://github.com/fkonovalov/obsidian-subscription-tracker)** - The best option if you want subscription tracking built directly on Obsidian Bases. It is a native, lightweight vault setup with subscription notes, Bases formulas, favicon support, and multi-currency support through manually edited or optionally auto-updated currency rates. The trade-off is that the workflow stays note-based: each subscription is a separate Markdown note with frontmatter.

**Expense and finance trackers** - Plugins like **[lberts/personal-finance](https://github.com/lberts/personal-finance)**, **[uuq007/obsidian-cashlog](https://github.com/uuq007/obsidian-cashlog)**, **[fengshuzi/coin-memo](https://github.com/fengshuzi/coin-memo)**, and **[thekalpit/tare-money](https://github.com/thekalpit/tare-money)** are about expenses, transactions, and money history. They can include subscription payments, but they do not treat subscriptions as a separate list of services to monitor.

**Ledger-based accounting tools** - **[mkshp-dev/obsidian-finance-plugin](https://github.com/mkshp-dev/obsidian-finance-plugin)** and **[bzimor/obsidian_hledger](https://github.com/bzimor/obsidian_hledger)** are built around Beancount or hledger workflows. They assume a ledger/accounting setup; Beancount Ledger also requires Python and local Beancount CLI packages. That is much broader and heavier than a lightweight subscription tracker.

<ins>**Custom Bases, Dataview, spreadsheets, and CSV workflows**</ins> - A similar tracker can be assembled with Bases views, Dataview queries, spreadsheets, or CSV files. This can be flexible, but it also means maintaining your own structure, views, sorting, and manual data files instead of using a focused subscription workflow.
