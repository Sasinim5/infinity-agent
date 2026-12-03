/**
 * Minimal Context7 MCP client (streamable HTTP transport, no dependencies).
 * Used as the search fallback: resolve a library from the query, then fetch
 * its docs via the get-library-docs tool.
 */

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

const ENDPOINT = "https://mcp.context7.com/mcp";
const PROTOCOL_VERSION = "2025-03-26";

function parseSseJsonRpc(raw: string): JsonRpcResponse | null {
  const dataLines = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart());
  for (const line of dataLines) {
    try {
      const parsed = JSON.parse(line) as JsonRpcResponse;
      if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
        return parsed;
      }
    } catch {
      // skip non-JSON SSE data lines
    }
  }
  return null;
}

async function postJson(
  payload: unknown,
  options: {
    sessionId: string | null;
    apiKey: string | null;
    proxyURL: string | null;
    timeoutMs: number;
  },
): Promise<{ sessionId: string | null; body: JsonRpcResponse | null }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (options.sessionId) {
    headers["mcp-session-id"] = options.sessionId;
  }
  if (options.apiKey) {
    headers["authorization"] = `Bearer ${options.apiKey}`;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      ...(options.proxyURL ? { proxy: options.proxyURL } : {}),
      signal: controller.signal,
      redirect: "follow",
    });
    const sessionId = response.headers.get("mcp-session-id");
    if (!response.ok && response.status !== 202) {
      throw new Error(`context7 http ${response.status} ${response.statusText}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    const raw = await response.text();
    const body = contentType.includes("text/event-stream")
      ? parseSseJsonRpc(raw)
      : raw
        ? (JSON.parse(raw) as JsonRpcResponse)
        : null;
    return { sessionId, body };
  } finally {
    clearTimeout(timeout);
  }
}

export class Context7Client {
  private readonly apiKey: string | null;
  private readonly proxyURL: string | null;
  private readonly timeoutMs: number;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(options: { apiKey?: string | null; proxyURL?: string | null; timeoutMs: number }) {
    this.apiKey = options.apiKey ?? null;
    this.proxyURL = options.proxyURL ?? null;
    this.timeoutMs = options.timeoutMs;
  }

  private async post(payload: unknown): Promise<JsonRpcResponse | null> {
    const { sessionId, body } = await postJson(payload, {
      sessionId: this.sessionId,
      apiKey: this.apiKey,
      proxyURL: this.proxyURL,
      timeoutMs: this.timeoutMs,
    });
    if (sessionId) {
      this.sessionId = sessionId;
    }
    return body;
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionId) {
      return;
    }
    const res = await this.post({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "infinity-agent", version: "0.1.0" },
      },
    });
    if (!res?.result) {
      throw new Error("context7 initialize failed");
    }
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.ensureSession();
    const res = await this.post({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "tools/call",
      params: { name, arguments: args },
    });
    if (res?.error) {
      throw new Error(`context7 tool error: ${res.error.message}`);
    }
    const result = res?.result as
      | { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
      | undefined;
    const text = (result?.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("\n");
    if (result?.isError) {
      throw new Error(`context7 tool failed: ${text.slice(0, 200)}`);
    }
    if (!text) {
      throw new Error("context7 returned empty content");
    }
    return text;
  }

  async searchDocs(query: string): Promise<{ libraryId: string; text: string }> {
    const listText = await this.callTool("resolve-library-id", {
      libraryName: query,
      query,
    });
    const match =
      listText.match(/Context7-compatible library ID:\s*(\/\S+)/i) ??
      listText.match(/(\/[a-z0-9_.-]+\/[a-z0-9_./-]+)/i);
    if (!match) {
      throw new Error("context7 could not resolve a library for the query");
    }
    const libraryId = match[1];
    const text = await this.callTool("query-docs", {
      libraryId,
      query,
    });
    return { libraryId, text };
  }
}
