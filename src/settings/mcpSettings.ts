import { Notice, type Setting, type SettingDefinitionItem, type SettingGroupItem } from "obsidian";
import { connectionSetups, parsePort, type ConnectionSetup, type ConnectionSetups } from "../mcp/config";
import type { McpServerController, McpServerStatus } from "../mcp/McpServerController";

/** Settings group for the opt-in agent (MCP) server; shown on desktop only. */

export function describeMcpStatus(status: McpServerStatus): string {
  switch (status.state) {
    case "off":
      return "Off. Agents cannot connect.";
    case "starting":
      return `Starting on port ${status.port}…`;
    case "listening":
      return `Listening on ${status.url}`;
    case "error":
      return status.message;
  }
}

async function copyText(document: Document, text: string, notice: string): Promise<void> {
  try {
    const clipboard = document.defaultView?.navigator.clipboard;
    if (!clipboard) throw new Error("Clipboard unavailable");
    await clipboard.writeText(text);
    new Notice(notice);
  } catch (error) {
    console.error("Failed to copy to the clipboard:", error);
    new Notice("Could not copy to the clipboard");
  }
}

export interface McpSettingsContext {
  controller: McpServerController;
  getDocument: () => Document;
  /** Called after the enabled state or port changes, to re-render the tab. */
  refresh: () => void;
  /** Keeps one live status listener, replacing the previous one; the tab drops it on hide. */
  trackStatusListener: (unsubscribe: () => void) => void;
}

function copiedNotice(agent: string, setup: ConnectionSetup): string {
  return setup.kind === "command"
    ? `${agent} command copied. Run it in a terminal.`
    : `${agent} config copied. Add it to ${setup.target ?? "the agent's configuration"}.`;
}

export function mcpSettingsGroup<K extends string>(context: McpSettingsContext): SettingDefinitionItem<K> {
  const { controller } = context;
  const config = controller.getConfig();
  const copy = (text: string, notice: string) => void copyText(context.getDocument(), text, notice);
  // Read at click time, so a requirement or token changed elsewhere is never copied stale.
  const setups = () => connectionSetups(
    controller.getUrl(),
    controller.getConfig().requireToken ? controller.getToken() : null
  );
  const copySetup = (agent: string, pick: (all: ConnectionSetups) => ConnectionSetup) => {
    const setup = pick(setups());
    copy(setup.text, copiedNotice(agent, setup));
  };

  const renderStatus = (setting: Setting) => {
    const update = (): void => { setting.setDesc(describeMcpStatus(controller.getStatus())); };
    update();
    context.trackStatusListener(controller.subscribe(update));
  };

  // Also offered while the requirement is off: a token handed out earlier must be
  // revocable before the requirement is turned on again.
  const tokenItems: SettingGroupItem<K>[] = config.requireToken || controller.hasToken()
    ? [{
      name: "Regenerate token",
      desc: config.requireToken
        ? "Connected agents stop working until they are set up with the new token."
        : "Replaces the earlier token, so agents that received it cannot use it when the requirement is turned on again.",
      render: (setting) => {
        setting.addButton((button) => {
          button.buttonEl.addClass("mod-warning");
          button.setButtonText("Regenerate").onClick(() => {
            controller.regenerateToken();
            new Notice("Access token regenerated. Update connected agents.");
          });
        });
      },
    }]
    : [];

  return {
    type: "group",
    heading: "AI agents (MCP)",
    items: [
      {
        name: "Enable MCP server",
        desc: "Lets AI agents on this computer read and change subscriptions and custom currencies. Runs only while Obsidian is open and accepts requests from this computer only. Saved on this device only.",
        render: (setting) => {
          setting.addToggle((toggle) => toggle
            .setValue(config.enabled)
            .onChange((enabled) => {
              void controller.setEnabled(enabled)
                .catch((error) => console.error("Failed to change the MCP server:", error))
                .finally(() => context.refresh());
            }));
        },
      },
      {
        name: "Status",
        render: renderStatus,
      },
      {
        name: "Port",
        desc: "Local port for the server, 1024–65535. Applying it restarts the server.",
        render: (setting) => {
          let draft = String(config.port);
          setting.addText((text) => text
            .setValue(draft)
            .setPlaceholder(String(config.port))
            .onChange((value) => { draft = value; }));
          setting.addButton((button) => button
            .setButtonText("Apply")
            .onClick(() => {
              const port = parsePort(draft);
              if (port === null) {
                new Notice("Enter a port between 1024 and 65535.");
                return;
              }
              void controller.setPort(port)
                .catch((error) => console.error("Failed to change the MCP port:", error))
                .finally(() => context.refresh());
            }));
        },
      },
      {
        name: "Require access token",
        desc: "Off: any program on this computer can use the server; web pages are always refused. On: agents must send the access token, which also protects against other users of this computer and accidentally forwarded ports.",
        render: (setting) => {
          setting.addToggle((toggle) => toggle
            .setValue(config.requireToken)
            .onChange((required) => {
              try {
                controller.setRequireToken(required);
              } catch (error) {
                console.error("Failed to change the MCP token requirement:", error);
                new Notice("Could not change the access token setting.");
              }
              context.refresh();
            }));
        },
      },
      {
        name: "Connect an agent",
        desc: config.requireToken
          ? "Copies a setup command or config block that includes the access token. For other agents, the block uses the common mcpServers format; you can also copy the URL and token separately."
          : "Copies a setup command or config block. For other agents, the block uses the common mcpServers format; you can also copy the URL.",
        render: (setting) => {
          setting.addButton((button) => button
            .setButtonText("Claude Code")
            .onClick(() => copySetup("Claude Code", (all) => all.claudeCode)));
          setting.addButton((button) => button
            .setButtonText("Codex")
            .onClick(() => copySetup("Codex", (all) => all.codex)));
          setting.addButton((button) => button
            .setButtonText("Other agents")
            .onClick(() => copySetup("Other agents", (all) => all.other)));
          setting.addButton((button) => button
            .setButtonText("URL")
            .onClick(() => copy(controller.getUrl(), "Server URL copied")));
          if (config.requireToken) {
            setting.addButton((button) => button
              .setButtonText("Token")
              .onClick(() => copy(controller.getToken(), "Access token copied")));
          }
        },
      },
      ...tokenItems,
    ],
  };
}
