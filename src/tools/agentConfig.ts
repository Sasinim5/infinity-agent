import type { ChatToolDefinition } from "../model/port";

export type AgentConfigSection = "mcp" | "search" | "router" | "keys";
export type AgentConfigAction =
  | "get"
  | "set_mcp_servers"
  | "set_search"
  | "set_router"
  | "add_key";

export interface AgentConfigOps {
  get: (section: AgentConfigSection) => Record<string, unknown>;
  setMcpServers: (servers: unknown[]) => Promise<Record<string, unknown>>;
  setSearch: (input: {
    proxyURL?: string | null;
    proxyAutoDetect?: boolean;
  }) => Promise<Record<string, unknown>>;
  setRouter: (mode: "off" | "auto") => Promise<Record<string, unknown>>;
  addKey: (input: {
    providerId: string;
    key: string;
    label?: string;
  }) => Promise<Record<string, unknown>>;
}

export function agentConfigSchema(): ChatToolDefinition {
  return {
    type: "function",
    function: {
      name: "agent_config",
      description:
        "Read or update Infinity Agent self-configuration (MCP/search/router/keys) without REST or tokens. Mutations require approval.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["get", "set_mcp_servers", "set_search", "set_router", "add_key"],
          },
          section: { type: "string", enum: ["mcp", "search", "router", "keys"] },
          servers: { type: "array", items: { type: "object" } },
          proxyURL: { type: "string" },
          proxyAutoDetect: { type: "boolean" },
          mode: { type: "string", enum: ["off", "auto"] },
          providerId: { type: "string" },
          key: { type: "string" },
          label: { type: "string" },
        },
        required: ["action"],
      },
    },
  };
}
