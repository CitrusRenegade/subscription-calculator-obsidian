import { Notice, type Setting, type SettingDefinitionItem } from "obsidian";
import { connectionCommands, MCP_TOKEN_ENV, parsePort } from "../mcp/config";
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

export function mcpSettingsGroup<K extends string>(context: McpSettingsContext): SettingDefinitionItem<K> {
  const { controller } = context;
  const config = controller.getConfig();
  const copy = (text: string, notice: string) => void copyText(context.getDocument(), text, notice);
  const commands = () => connectionCommands(controller.getUrl(), controller.getToken());

  const renderStatus = (setting: Setting) => {
    const update = (): void => { setting.setDesc(describeMcpStatus(controller.getStatus())); };
    update();
    context.trackStatusListener(controller.subscribe(update));
  };

  return {
    type: "group",
    heading: "AI agents (MCP)",
    items: [
      {
        name: "Enable MCP server",
        desc: "Lets AI agents on this computer read and change subscriptions and custom currencies. Runs only while Obsidian is open and accepts local requests with the access token. Saved on this device only.",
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
        name: "Connect an agent",
        desc: `Copies a setup command. Codex and pi read the token from the ${MCP_TOKEN_ENV} environment variable; copy the token separately.`,
        render: (setting) => {
          setting.addButton((button) => button
            .setButtonText("Claude Code")
            .onClick(() => copy(commands().claudeCode, "Claude Code command copied")));
          setting.addButton((button) => button
            .setButtonText("Codex")
            .onClick(() => copy(commands().codex, "Codex command copied")));
          setting.addButton((button) => button
            .setButtonText("Pi")
            .onClick(() => copy(commands().pi, "Pi command copied")));
          setting.addButton((button) => button
            .setButtonText("Token")
            .onClick(() => copy(controller.getToken(), "Access token copied")));
        },
      },
      {
        name: "Regenerate token",
        desc: "Connected agents stop working until they are set up with the new token.",
        render: (setting) => {
          setting.addButton((button) => {
            button.buttonEl.addClass("mod-warning");
            button.setButtonText("Regenerate").onClick(() => {
              controller.regenerateToken();
              new Notice("Access token regenerated. Update connected agents.");
            });
          });
        },
      },
    ],
  };
}
