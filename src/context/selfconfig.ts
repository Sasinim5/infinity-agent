/**
 * Self-configuration knowledge block, injected into every system prompt.
 * The agent IS infinity-agent — when the user asks to configure "the agent"
 * (MCP servers, providers, keys, proxy, router), this block teaches the local
 * mechanisms so the model never has to burn tokens researching how.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface SelfConfigInfo {
  configPath: string;
  dataDirAbs: string;
}

export function buildSelfConfigBlock(info: SelfConfigInfo): string {
  const guidePath = resolve(info.configPath, "..", "docs", "SELF_CONFIG.md");
  const lines = [
    "[Self-configuration — you ARE infinity-agent]",
    "Configure the agent itself via the `agent_config` tool (do not use shell/REST/token scraping):",
    '- Read: {"action":"get","section":"mcp"|"search"|"router"|"keys"}',
    '- MCP: {"action":"set_mcp_servers","servers":[...]} (stdio command[] or HTTP url entries)',
    '- Search proxy: {"action":"set_search","proxyURL":"http://...","proxyAutoDetect":true}',
    '- Router: {"action":"set_router","mode":"off"|"auto"}',
    '- Keys (masked listing only): {"action":"add_key","providerId":"...","key":"...","label":"..."}',
    `Config file path: ${info.configPath} (edit only when no tool action exists; restart required — never restart yourself).`,
    `Never read or print secrets from credential files. Data dir: ${info.dataDirAbs}.`,
  ];
  if (existsSync(guidePath)) {
    lines.push(`Guide: ${guidePath}`);
  }
  return lines.join("\n");
}
