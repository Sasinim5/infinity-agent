/**
 * MCP server manager: owns one McpClient per configured server, tracks
 * connection state for the UI, and routes namespaced tool calls
 * (`mcp__<server>__<tool>`) to the right client.
 */
import { McpClient, type McpServerConfig, type McpToolInfo } from "./client";
import type { ImageContent } from "../model/port";

export type McpServerStatus = "connecting" | "connected" | "error";

export interface McpServerState {
  name: string;
  transport: "stdio" | "http";
  status: McpServerStatus;
  toolCount: number;
  tools: McpToolInfo[];
  error: string | null;
  /** enforceFor:["auto"] is configured. */
  autoEnforce: boolean;
  /** The editor-attached project path, or null when nothing is attached —
      a green transport with NO project is a silently-dead enforcement gate. */
  attachedProject: string | null;
}

const CONNECT_TIMEOUT_MS = 30000;
const CALL_TIMEOUT_MS = 60000;

/** Tool names must match [a-zA-Z0-9_-]+ for function-calling APIs. */
export function mcpServerPrefix(server: string): string {
  return `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__`;
}

export function mcpToolName(server: string, tool: string): string {
  const clean = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${mcpServerPrefix(server)}${clean(tool)}`;
}

interface McpCallTarget {
  server: string;
  tool: string;
}

export class McpManager {
  private readonly servers = new Map<
    string,
    { config: McpServerConfig; client: McpClient; state: McpServerState }
  >();
  private onChange: (() => void) | null = null;
  /** Auto-reconnect: per-server retry timers + exponential backoff (5s→60s cap).
      A server whose target (e.g. the Godot editor) starts AFTER the agent
      self-heals instead of staying errored until restart. */
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly retryDelay = new Map<string, number>();
  /** Auto-bound project paths (enforceFor: ["auto"]): the path the server
      itself reports (e.g. the Godot editor's open project), probed after
      connect and lazily refreshed — enforcement follows the attached project
      instead of a hardcoded workspace list. */
  private readonly attachedProjects = new Map<string, { path: string | null; probedAt: number }>();
  /** Cooldown for forced re-attach when the auto probe reports no project —
      the bridge may have attached before the editor ever opened (a stale
      attach that transport-level reconnect never heals). */
  private readonly reattachCooldown = new Map<string, number>();
  private static readonly PROBE_TTL_MS = 60000;

  constructor(
    configs: McpServerConfig[],
    private readonly proxyURL: string | null,
  ) {
    for (const config of configs) {
      if (config.enabled === false || !config.name || (!config.command?.length && !config.url)) {
        continue;
      }
      const client = new McpClient(config, proxyURL);
      this.servers.set(config.name, {
        config,
        client,
        state: {
          name: config.name,
          transport: client.transportKind,
          status: "connecting",
          toolCount: 0,
          tools: [],
          error: null,
          autoEnforce: (config.enforceFor ?? []).some((p) => p.toLowerCase() === "auto"),
          attachedProject: null,
        },
      });
    }
  }

  get serverCount(): number {
    return this.servers.size;
  }

  /** Hot-add or hot-update a server (no restart). Existing name → reconnect
      with the new config. Connection runs async; state is visible immediately. */
  addServer(config: McpServerConfig): void {
    const existing = this.servers.get(config.name);
    if (existing) {
      void existing.client.reset().catch(() => null);
      this.servers.delete(config.name);
    }
    this.clearRetry(config.name);
    const client = new McpClient(config, this.proxyURL);
    this.servers.set(config.name, {
      config,
      client,
      state: {
        name: config.name,
        transport: client.transportKind,
        status: "connecting",
        toolCount: 0,
        tools: [],
        error: null,
        autoEnforce: (config.enforceFor ?? []).some((p) => p.toLowerCase() === "auto"),
        attachedProject: null,
      },
    });
    this.emitChange();
    void this.connect(config.name);
  }

  /** Hot-remove a server; its tools disappear from registries on next sync. */
  async removeServer(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) {
      return;
    }
    this.clearRetry(name);
    this.servers.delete(name);
    this.emitChange();
    await entry.client.reset().catch(() => null);
  }

  setOnChange(listener: (() => void) | null): void {
    this.onChange = listener;
  }

  private emitChange(): void {
    this.onChange?.();
  }

  /** Connect all servers in parallel; individual failures never throw. */
  async start(): Promise<void> {
    await Promise.all([...this.servers.keys()].map((name) => this.connect(name)));
  }

  async connect(name: string): Promise<void> {
    const entry = this.servers.get(name);
    if (!entry) {
      return;
    }
    entry.state.status = "connecting";
    entry.state.error = null;
    this.emitChange();
    try {
      await entry.client.reset();
      const tools = await entry.client.listTools(CONNECT_TIMEOUT_MS);
      entry.state.tools = tools;
      entry.state.toolCount = tools.length;
      entry.state.status = "connected";
      entry.state.error = null;
      this.clearRetry(name);
      if ((entry.config.enforceFor ?? []).some((p) => p.toLowerCase() === "auto")) {
        void this.probeAttachedProject(name);
      }
    } catch (error) {
      entry.state.status = "error";
      entry.state.tools = [];
      entry.state.toolCount = 0;
      const stderr = entry.client.stderrTail().trim();
      entry.state.error =
        `${error instanceof Error ? error.message : String(error)}${stderr ? ` | stderr: ${stderr.slice(-200)}` : ""}`.slice(0, 400);
      this.scheduleRetry(name);
    }
    this.emitChange();
  }

  private scheduleRetry(name: string): void {
    if (this.retryTimers.has(name)) {
      return;
    }
    const entry = this.servers.get(name);
    if (!entry || entry.config.enabled === false) {
      return;
    }
    const delay = this.retryDelay.get(name) ?? 5000;
    this.retryDelay.set(name, Math.min(delay * 2, 60000));
    const timer = setTimeout(() => {
      this.retryTimers.delete(name);
      const current = this.servers.get(name);
      if (!current || current.state.status === "connected" || current.state.status === "connecting") {
        return;
      }
      void this.connect(name);
    }, delay);
    this.retryTimers.set(name, timer);
  }

  private clearRetry(name: string): void {
    const timer = this.retryTimers.get(name);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(name);
    }
    this.retryDelay.delete(name);
  }

  listStates(): McpServerState[] {
    return [...this.servers.values()].map((entry) => {
      const autoEnforce = (entry.config.enforceFor ?? []).some((p) => p.toLowerCase() === "auto");
      // Keep the attached-project cache fresh on status reads (TTL-gated) so
      // the UI can warn about a green transport with no editor attached.
      if (autoEnforce && entry.state.status === "connected") {
        const cached = this.attachedProjects.get(entry.config.name);
        if (!cached || Date.now() - cached.probedAt >= McpManager.PROBE_TTL_MS) {
          void this.probeAttachedProject(entry.config.name);
        }
      }
      return {
        ...entry.state,
        tools: entry.state.tools.map((t) => ({ ...t })),
        autoEnforce,
        attachedProject: this.attachedProjects.get(entry.config.name)?.path ?? null,
      };
    });
  }

  /** All tools across connected servers, pre-namespaced for the registry. */
  toolDefinitions(): Array<{
    namespacedName: string;
    server: string;
    tool: string;
    description: string;
    inputSchema: Record<string, unknown>;
    readOnlyHint: boolean;
  }> {
    const out: Array<{
      namespacedName: string;
      server: string;
      tool: string;
      description: string;
      inputSchema: Record<string, unknown>;
      readOnlyHint: boolean;
    }> = [];
    for (const entry of this.servers.values()) {
      if (entry.state.status !== "connected") {
        continue;
      }
      for (const tool of entry.state.tools) {
        out.push({
          namespacedName: mcpToolName(entry.config.name, tool.name),
          server: entry.config.name,
          tool: tool.name,
          description: `[MCP:${entry.config.name}] ${tool.description ?? tool.name}`,
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
          readOnlyHint: tool.annotations?.readOnlyHint === true,
        });
      }
    }
    return out;
  }

  resolveTarget(namespacedName: string): McpCallTarget | null {
    for (const entry of this.servers.values()) {
      for (const tool of entry.state.tools) {
        if (mcpToolName(entry.config.name, tool.name) === namespacedName) {
          return { server: entry.config.name, tool: tool.name };
        }
      }
    }
    return null;
  }

  /**
   * MCP-first enforcement: when a CONNECTED server declares this workspace via
   * `enforceFor`, direct file writes are gated in favor of its tools. Returns
   * null when no enforcement applies (server missing/errored → fallback to
   * normal file tools, exactly the requested behavior).
   */
  /** Probe the project path the server reports (enforceFor: ["auto"]). */
  private async probeAttachedProject(name: string): Promise<string | null> {
    const entry = this.servers.get(name);
    if (!entry || entry.state.status !== "connected") {
      return null;
    }
    const cached = this.attachedProjects.get(name);
    if (cached && Date.now() - cached.probedAt < McpManager.PROBE_TTL_MS) {
      return cached.path;
    }
    const probe = entry.config.enforceProbe ?? {
      tool: "session_manage",
      args: { op: "list" } as Record<string, unknown>,
      field: "project_path",
    };
    let path: string | null = null;
    try {
      const { text } = await entry.client.callTool(probe.tool, probe.args ?? {}, 15000);
      const field = probe.field ?? "project_path";
      const m = text.match(new RegExp(`"${field}"\\s*:\\s*"([^"]+)"`));
      path = m ? m[1].replace(/\\\\/g, "\\") : null;
    } catch {
      path = null;
    }
    // Stale-attach healing: an auto-bound server reporting NO project may be a
    // bridge that attached before the editor opened (transport stays healthy,
    // so the failure-reconnect never fires). Reset the client so its next call
    // rebuilds the bridge against the now-open editor. Cooldown 2 min: an
    // editor genuinely closed is also a legitimate state — slow retry, not a
    // restart loop.
    if (!path && (entry.config.enforceFor ?? []).some((p) => p.toLowerCase() === "auto")) {
      const lastReattach = this.reattachCooldown.get(name) ?? 0;
      if (Date.now() - lastReattach > 120_000) {
        this.reattachCooldown.set(name, Date.now());
        void entry.client.reset().catch(() => null);
      }
    }
    this.attachedProjects.set(name, { path, probedAt: Date.now() });
    return path;
  }

  enforcementFor(
    workspaceCwd: string,
    filePath?: string,
  ): { server: string; extensions: string[] | null } | null {
    // Windows paths are case-insensitive with "\" separators; POSIX paths are
    // case-sensitive with "/". Normalize per-platform, not Windows-only.
    const isWin = process.platform === "win32";
    const normalize = (p: string): string => {
      const sep = isWin ? p.replace(/\//g, "\\") : p;
      const trimmed = sep.replace(isWin ? /\\+$/ : /\/+$/, "");
      return isWin ? trimmed.toLowerCase() : trimmed;
    };
    const cwdNorm = normalize(workspaceCwd);
    for (const entry of this.servers.values()) {
      if (entry.state.status !== "connected") {
        continue;
      }
      const prefixes = entry.config.enforceFor ?? [];
      const staticPrefixes = prefixes.filter((p) => p.toLowerCase() !== "auto");
      let matched = staticPrefixes.some((prefix) => cwdNorm.startsWith(normalize(prefix)));
      if (!matched && prefixes.some((p) => p.toLowerCase() === "auto")) {
        const cached = this.attachedProjects.get(entry.config.name);
        if (!cached || Date.now() - cached.probedAt >= McpManager.PROBE_TTL_MS) {
          void this.probeAttachedProject(entry.config.name); // async refresh; use cached value now
        }
        if (cached?.path) {
          matched = cwdNorm.startsWith(normalize(cached.path));
        }
      }
      if (!matched) {
        continue;
      }
      const extensions = entry.config.enforceExtensions?.length
        ? entry.config.enforceExtensions
        : null;
      if (extensions && filePath) {
        const lower = filePath.toLowerCase();
        if (!extensions.some((ext) => lower.endsWith(ext))) {
          continue;
        }
      }
      return { server: entry.config.name, extensions: extensions ?? null };
    }
    return null;
  }

  async callTool(target: McpCallTarget, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; images: ImageContent[] }> {
    const entry = this.servers.get(target.server);
    if (!entry) {
      throw new Error(`unknown MCP server "${target.server}"`);
    }
    try {
      return await entry.client.callTool(target.tool, args, CALL_TIMEOUT_MS, signal);
    } catch (error) {
      // Transport-level failure (process died / connection dropped): mark the
      // server errored so the UI reflects it; next call or manual reconnect
      // re-initializes from scratch.
      const message = error instanceof Error ? error.message : String(error);
      if (/not running|timed out|http \d|exited/i.test(message)) {
        entry.state.status = "error";
        entry.state.error = message.slice(0, 400);
        await entry.client.reset().catch(() => null);
        this.emitChange();
      }
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    for (const name of [...this.retryTimers.keys()]) {
      this.clearRetry(name);
    }
    await Promise.all(
      [...this.servers.values()].map((entry) => entry.client.reset().catch(() => null)),
    );
    // Keep the invariant "enforcement active ⟺ status connected" true even
    // after teardown (e.g. tests or future in-process restarts).
    for (const entry of this.servers.values()) {
      entry.state.status = "error";
      entry.state.error = entry.state.error ?? "disconnected";
    }
  }
}
