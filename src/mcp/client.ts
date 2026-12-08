/**
 * Minimal MCP client (no dependencies), two transports:
 * - stdio: spawns the server process, newline-delimited JSON-RPC on stdin/stdout
 * - http:  streamable HTTP transport (same shape as the Context7 client)
 * Covers the tools capability only: initialize → tools/list → tools/call.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerEntry } from "../config";
import type { ImageContent } from "../model/port";
import { killProcessTree } from "../util/processTree";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** MCP tool annotations (readOnlyHint etc.) — used to skip write-gating
      for tools the server declares read-only (REVIEW IA-003). */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/** Cap MCP-returned images: per-image base64 payload, count, and total budget. */
export const MCP_IMAGE_MAX_COUNT = 4;
export const MCP_IMAGE_MAX_BYTES = 3 * 1024 * 1024;
export const MCP_IMAGE_MAX_TOTAL_BYTES = 12 * 1024 * 1024;

const MCP_IMAGE_OMITTED_NOTE = "[image omitted: exceeds size/count limit]";

export interface McpContentBlock {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

/**
 * Extract text and image content from a tools/call response, capping images:
 * at most MCP_IMAGE_MAX_COUNT images, each at most MCP_IMAGE_MAX_BYTES of base64,
 * and at most MCP_IMAGE_MAX_TOTAL_BYTES across all attached images. Images beyond
 * the limits are not attached; a text note is appended to the returned text instead.
 */
export function extractMcpResult(blocks: McpContentBlock[]): { text: string; images: ImageContent[] } {
  const text = blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
  const images: ImageContent[] = [];
  const notes: string[] = [];
  let totalBytes = 0;
  for (const block of blocks) {
    if (block.type !== "image" || typeof block.data !== "string" || block.data.length === 0) continue;
    const overSize = block.data.length > MCP_IMAGE_MAX_BYTES;
    const overCount = images.length >= MCP_IMAGE_MAX_COUNT;
    const overTotal = totalBytes + block.data.length > MCP_IMAGE_MAX_TOTAL_BYTES;
    if (overSize || overCount || overTotal) {
      notes.push(MCP_IMAGE_OMITTED_NOTE);
      continue;
    }
    images.push({
      data: block.data,
      mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/png",
    });
    totalBytes += block.data.length;
  }
  const parts = [text, ...notes].filter((part) => part.length > 0);
  return {
    text: parts.length > 0 ? parts.join("\n") : images.length > 0 ? "" : "(tool returned no content)",
    images,
  };
}

/** Canonical shape lives in config.ts (mcp.servers entries). */
export type McpServerConfig = McpServerEntry;

interface JsonRpcMessage {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Env passed to stdio MCP servers: a minimal base (process/node/proxy vars)
 * plus explicit config entries — NOT the full process.env, so third-party
 * server code can't read provider API keys (mirrors the shell tool's stance).
 */
const MCP_BASE_ENV_KEYS = [
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "OS",
  "SystemRoot",
  "SystemDrive",
  "ProgramData",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "NUMBER_OF_PROCESSORS",
  "SHELL",
  "LANG",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

export function buildMcpChildEnv(
  extra?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of MCP_BASE_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  return { ...env, ...(extra ?? {}) };
}

export interface McpTransport {
  /** True once the transport can no longer serve requests (e.g. stdio server exited or was killed). */
  readonly dead: boolean;
  request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
}

/* ---------------- stdio transport ---------------- */

class StdioTransport implements McpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private nextId = 1;
  private buffer = "";
  private exited = false;
  /** Tail of stderr, surfaced in error states for diagnosis. */
  stderrTail = "";

  get dead(): boolean {
    return this.exited;
  }

  constructor(config: McpServerConfig) {
    const [cmd, ...args] = config.command ?? [];
    this.child = spawn(cmd, args, {
      env: buildMcpChildEnv(config.env),
      cwd: config.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Own process group so a timeout kill can take the whole tree (POSIX).
      ...(process.platform === "win32" ? {} : { detached: true }),
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.child.on("exit", (code) => {
      this.exited = true;
      const err = new Error(
        `mcp server "${config.name}" exited (code ${code ?? "?"})${this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-300)}` : ""}`,
      );
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    });
    this.child.on("error", (error) => {
      this.exited = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
    });
  }

  /**
   * Force-kill the server process (and its tree). Used when a request times
   * out: a wedged server must not keep serving later calls, and a write that
   * only lands after the timeout must not execute against a "dead" client.
   */
  private killProcessTree(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    const err = new Error("mcp server process killed after request timeout");
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    const pid = this.child.pid;
    if (!pid) {
      this.child.kill("SIGKILL");
      return;
    }
    void killProcessTree(pid, () => this.child.kill());
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) {
        this.onLine(line);
      }
      idx = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return; // non-JSON stdout noise from the server
    }
    if (typeof msg.id !== "number") {
      return; // notification or server-initiated request: ignored (tools-only client)
    }
    const entry = this.pending.get(msg.id);
    if (!entry) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(`mcp error ${msg.error.code}: ${msg.error.message}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  async request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.exited) {
      throw new Error("mcp server process is not running");
    }
    if (signal?.aborted) {
      throw new Error("Aborted");
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp request "${method}" timed out after ${timeoutMs}ms`));
        // A wedged server must not keep serving later calls, and a write that
        // only lands after the timeout must not execute — kill it so the
        // client re-spawns and re-initializes on the next call.
        this.killProcessTree();
      }, timeoutMs);
      // Task-level cancel: stop WAITING for the response. The server-side
      // operation may still complete (stdio has no reliable cancel) — the
      // caller treats this as "cancel requested", not "side effects undone".
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        const error = new Error("Aborted");
        error.name = "AbortError";
        reject(error);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
        timer,
      });
      this.child.stdin.write(`${payload}\n`, (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        }
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.exited) {
      return;
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<void> {
    if (this.exited) {
      return;
    }
    this.exited = true;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    this.child.kill();
  }
}

/* ---------------- streamable HTTP transport ---------------- */

function parseSseJsonRpc(raw: string): JsonRpcMessage | null {
  const dataLines = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  for (const line of dataLines) {
    try {
      const parsed = JSON.parse(line) as JsonRpcMessage;
      if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
        return parsed;
      }
    } catch {
      // skip non-JSON SSE data lines
    }
  }
  return null;
}

class HttpTransport implements McpTransport {
  readonly dead = false;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly proxyURL: string | null,
  ) {}

  private async post(
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonRpcMessage | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...this.headers,
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
        },
        body: JSON.stringify(payload),
        ...(this.proxyURL ? { proxy: this.proxyURL } : {}),
        signal: controller.signal,
        redirect: "follow",
      });
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId) {
        this.sessionId = sessionId;
      }
      if (!response.ok && response.status !== 202) {
        const text = await response.text().catch(() => "");
        throw new Error(`mcp http ${response.status} ${response.statusText}: ${text.slice(0, 200)}`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      const raw = await response.text();
      if (contentType.includes("text/event-stream")) {
        return parseSseJsonRpc(raw);
      }
      return raw ? (JSON.parse(raw) as JsonRpcMessage) : null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs, signal);
    if (!res) {
      throw new Error(`mcp http request "${method}" returned no JSON-RPC body`);
    }
    if (res.error) {
      throw new Error(`mcp error ${res.error.code}: ${res.error.message}`);
    }
    if (res.id !== undefined && res.id !== id) {
      throw new Error(
        `mcp http response id mismatch: expected ${id}, got ${JSON.stringify(res.id)}`,
      );
    }
    return res.result;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params }, 10000).catch(() => null);
  }

  async close(): Promise<void> {
    // Stateless from our side; nothing to release.
  }
}

/* ---------------- client ---------------- */

export class McpClient {
  private transport: McpTransport | null = null;
  private initialized = false;

  constructor(
    private readonly config: McpServerConfig,
    private readonly proxyURL: string | null,
  ) {}

  get transportKind(): "stdio" | "http" {
    return this.config.url ? "http" : "stdio";
  }

  private ensureTransport(): McpTransport {
    if (this.transport?.dead) {
      // Transport died (e.g. stdio server killed after a request timeout):
      // drop it so the next call re-spawns/re-connects and re-initializes.
      const stale = this.transport;
      this.transport = null;
      this.initialized = false;
      void stale.close().catch(() => null);
    }
    if (!this.transport) {
      this.transport = this.config.url
        ? new HttpTransport(this.config.url, this.config.headers ?? {}, this.proxyURL)
        : new StdioTransport(this.config);
    }
    return this.transport;
  }

  private async ensureInitialized(timeoutMs: number): Promise<McpTransport> {
    const transport = this.ensureTransport();
    if (!this.initialized) {
      await transport.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "infinity-agent", version: "0.1.0" },
        },
        timeoutMs,
      );
      await transport.notify("notifications/initialized");
      this.initialized = true;
    }
    return transport;
  }

  async listTools(timeoutMs: number): Promise<McpToolInfo[]> {
    const transport = await this.ensureInitialized(timeoutMs);
    const result = (await transport.request("tools/list", {}, timeoutMs)) as
      | { tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> }
      | undefined;
    return (result?.tools ?? [])
      .filter((t): t is { name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } } =>
        typeof t.name === "string" && t.name.length > 0,
      )
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }));
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ text: string; images: ImageContent[] }> {
    const transport = await this.ensureInitialized(timeoutMs);
    const result = (await transport.request("tools/call", { name, arguments: args }, timeoutMs, signal)) as
      | { content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }
      | undefined;
    const blocks = (result?.content ?? []) as McpContentBlock[];
    const { text, images } = extractMcpResult(blocks);
    if (result?.isError) {
      throw new Error(text ? text.slice(0, 400) : "mcp tool reported an error");
    }
    return { text, images };
  }

  /** Drop the transport so the next call re-spawns/re-connects and re-initializes. */
  async reset(): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    this.initialized = false;
    if (transport) {
      await transport.close().catch(() => null);
    }
  }

  stderrTail(): string {
    return this.transport instanceof StdioTransport ? this.transport.stderrTail : "";
  }
}
