/**
 * Self-configuration knowledge block, injected into every system prompt.
 * The agent IS infinity-agent — when the user asks to configure "the agent"
 * (MCP servers, providers, keys, proxy, router), this block teaches the local
 * mechanisms so the model never has to burn tokens researching how.
 */
import { resolve } from "node:path";

export interface SelfConfigInfo {
  startupCwd: string;
  dataDirAbs: string;
  webPort: number;
}

export function resolveWebPort(configWebPort: number): number {
  return Number(process.env.IA_PORT) || configWebPort || 8788;
}

export function buildSelfConfigBlock(info: SelfConfigInfo): string {
  const configPath = resolve(info.startupCwd, "config.json");
  const guidePath = resolve(info.startupCwd, "docs", "SELF_CONFIG.md");
  return [
    "[Self-configuration — you ARE infinity-agent]",
    "To configure the agent itself (MCP servers, providers, models, keys, proxy, router), do NOT research externally — use these local mechanisms:",
    `- Live-apply REST (preferred, no restart): base http://127.0.0.1:${info.webPort} (call it with the shell tool):`,
    '  · MCP servers: GET /api/config/mcp → edit the servers array → PUT /api/config/mcp with {"servers":[...]} — connections hot-reload. Entry (stdio): {"name":"x","command":["npx","-y","pkg"],"enabled":true}; (HTTP): {"name":"x","url":"http://...","enabled":true}. Verify: GET /api/mcp (status "connected" + toolCount).',
    '  · Proxy: PUT /api/config/search {"proxyURL":"http://127.0.0.1:7897","proxyAutoDetect":true} (empty proxyURL + autoDetect re-reads the system proxy).',
    '  · Router mode: PUT /api/config/router {"mode":"off"|"auto"}.',
    '  · API keys: POST /api/providers/{providerId}/keys {"key":"...","label":"..."}; list pools: GET /api/keys.',
    `- Config file ${configPath}: only for settings without a REST path; file edits require a server restart — tell the user, never restart the server process yourself.`,
    `- API keys are managed ONLY via the keys REST endpoints above: never read credential files (auth.json is hard-blocked in the file tools) and never print key material. Data dir: ${info.dataDirAbs}. Full schema guide: ${guidePath} (read_file it when you need details beyond this block).`,
    "- Workflow: apply via REST → verify with the matching GET → report what changed. If the user names an MCP server/repo, you only need its run command (npx/uvx/binary) — the configuration mechanism is above.",
  ].join("\n");
}
