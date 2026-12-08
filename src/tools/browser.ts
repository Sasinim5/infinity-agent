import type { ChatToolDefinition, ImageContent } from "../model/port";
import { getDesktopBridge, isDesktopBridgeAvailable } from "../desktop/bridge";
import { fileURLToPath } from "node:url";

type JsonRecord = Record<string, unknown>;

interface BrowserToolContext {
  signal?: AbortSignal;
  checkReadable?: (path: string) => void;
}

export interface BrowserToolDefinition {
  schema: ChatToolDefinition;
  requiresPermission: boolean;
  run: (
    args: JsonRecord,
    ctx: BrowserToolContext,
  ) => Promise<string | { text: string; images: ImageContent[] }>;
}

interface BrowserTab {
  id: string;
  url: string;
  title: string;
  active?: boolean;
}

interface BrowserElement {
  ref: string;
  role?: string;
  name?: string;
  tag?: string;
}

interface BrowserSnapshot {
  tabId: string;
  url: string;
  title: string;
  text?: string;
  elements?: BrowserElement[];
}

interface BrowserConsoleEntry {
  level?: string;
  message?: string;
  sourceId?: string;
  line?: number;
  ts?: string;
}

interface BrowserConsoleResult {
  entries?: BrowserConsoleEntry[];
  errors?: BrowserConsoleEntry[];
}

interface BrowserScreenshot {
  mime: string;
  data: string;
  width?: number;
  height?: number;
}

const SNAPSHOT_TEXT_LIMIT = 12_000;
const CONSOLE_LINE_LIMIT = 100;
const EVAL_SUMMARY_LIMIT = 200;

function readString(args: JsonRecord, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function readBoolean(args: JsonRecord, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === "boolean" ? value : undefined;
}

function ensureSingleTarget(args: JsonRecord): { ref?: string; selector?: string } {
  const ref = readString(args, "ref");
  const selector = readString(args, "selector");
  if ((ref ? 1 : 0) + (selector ? 1 : 0) !== 1) {
    throw new Error("exactly one of ref or selector is required");
  }
  return { ...(ref ? { ref } : {}), ...(selector ? { selector } : {}) };
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}\n[truncated ${text.length - limit} chars]`;
}

function truncateLine(value: string, limit = 500): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}...`;
}

function formatElementLine(element: BrowserElement): string {
  const role = element.role?.trim() || "element";
  const name = element.name?.trim();
  const tag = element.tag?.trim();
  const namePart = name ? ` "${name}"` : "";
  const tagPart = tag ? ` <${tag}>` : "";
  return `[${element.ref}] ${role}${namePart}${tagPart}`;
}

function parseOpenUrl(url: string): { filePath: string | null } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("url must be a valid absolute URL");
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
    throw new Error("url protocol must be http, https, or file");
  }
  if (parsed.protocol !== "file:") {
    return { filePath: null };
  }
  try {
    return { filePath: fileURLToPath(parsed) };
  } catch {
    throw new Error("url must be a valid file URL");
  }
}

function formatConsoleEntries(label: string, entries: BrowserConsoleEntry[]): string {
  if (entries.length === 0) {
    return `${label}: (none)`;
  }
  const shown = entries.slice(-CONSOLE_LINE_LIMIT);
  const lines = shown.map((entry) => {
    const level = entry.level ?? "log";
    const source = entry.sourceId ? ` ${entry.sourceId}` : "";
    const line = typeof entry.line === "number" ? `:${entry.line}` : "";
    const ts = entry.ts ? `${entry.ts} ` : "";
    const msg = truncateLine(entry.message ?? "");
    return `- ${ts}[${level}]${source}${line} ${msg}`.trimEnd();
  });
  return `${label} (${shown.length}/${entries.length}):\n${lines.join("\n")}`;
}

export function browserEvalApprovalSummary(args: JsonRecord): string {
  const expression = readString(args, "expression") ?? "";
  return `browser_eval: ${truncateLine(expression.replace(/\s+/g, " ").trim(), EVAL_SUMMARY_LIMIT) || "(empty)"}`;
}

export function getDesktopBrowserTools(options: {
  supportsVision: () => boolean;
}): BrowserToolDefinition[] {
  if (!isDesktopBridgeAvailable()) {
    return [];
  }
  const bridge = getDesktopBridge();
  const request = <T>(method: string, params: JsonRecord, ctx: BrowserToolContext): Promise<T> =>
    bridge.request(method, params, 30_000, ctx.signal) as Promise<T>;

  return [
    {
      schema: {
        type: "function",
        function: {
          name: "browser_open",
          description:
            "Open a URL in the desktop app's isolated browser pane. Use snapshot next to inspect refs for click/type.",
          parameters: {
            type: "object",
            properties: {
              url: { type: "string" },
              new_tab: { type: "boolean" },
            },
            required: ["url"],
          },
        },
      },
      requiresPermission: true,
      run: async (args, ctx) => {
        const url = readString(args, "url");
        if (!url) {
          throw new Error("url is required");
        }
        const { filePath } = parseOpenUrl(url);
        if (filePath) {
          if (!ctx.checkReadable) {
            throw new Error("file URL validation is unavailable");
          }
          try {
            ctx.checkReadable(filePath);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`file URL is not readable from this workspace: ${detail}`);
          }
        }
        const result = await request<BrowserSnapshot>("open", { url, newTab: readBoolean(args, "new_tab") }, ctx);
        return `opened: ${result.url}\ntitle: ${result.title || "(untitled)"}\nnext: call browser_snapshot to inspect page refs`;
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_snapshot",
          description:
            "Read the active page in the desktop app browser pane. Prefer refs from this output for click/type actions.",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      },
      requiresPermission: false,
      run: async (_args, ctx) => {
        const result = await request<BrowserSnapshot>("snapshot", {}, ctx);
        const elements = (result.elements ?? []).map(formatElementLine);
        const text = truncate(result.text ?? "", SNAPSHOT_TEXT_LIMIT);
        return [
          `url: ${result.url}`,
          `title: ${result.title || "(untitled)"}`,
          "elements:",
          elements.length > 0 ? elements.join("\n") : "(none)",
          "",
          "text:",
          text || "(empty)",
        ].join("\n");
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_click",
          description:
            "Click an element in the desktop app browser pane by ref (preferred) or CSS selector.",
          parameters: {
            type: "object",
            properties: {
              ref: { type: "string" },
              selector: { type: "string" },
            },
          },
        },
      },
      requiresPermission: true,
      run: async (args, ctx) => {
        const target = ensureSingleTarget(args);
        const result = await request<{ url: string; title: string }>("click", target, ctx);
        return `clicked\nurl: ${result.url}\ntitle: ${result.title || "(untitled)"}`;
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_type",
          description:
            "Type into the desktop app browser pane by ref (preferred) or selector; supports clear and submit.",
          parameters: {
            type: "object",
            properties: {
              ref: { type: "string" },
              selector: { type: "string" },
              text: { type: "string" },
              clear: { type: "boolean" },
              submit: { type: "boolean" },
            },
            required: ["text"],
          },
        },
      },
      requiresPermission: true,
      run: async (args, ctx) => {
        const text = readString(args, "text");
        if (typeof text !== "string") {
          throw new Error("text is required");
        }
        const target = ensureSingleTarget(args);
        const result = await request<{ url: string; title: string }>(
          "type",
          {
            ...target,
            text,
            clear: readBoolean(args, "clear"),
            submit: readBoolean(args, "submit"),
          },
          ctx,
        );
        return `typed\nurl: ${result.url}\ntitle: ${result.title || "(untitled)"}`;
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_screenshot",
          description:
            "Capture a screenshot from the desktop app browser pane for visual verification.",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      },
      requiresPermission: false,
      run: async (_args, ctx) => {
        if (!options.supportsVision()) {
          return "current model has no vision support; use browser_snapshot for textual inspection";
        }
        const result = await request<BrowserScreenshot>("screenshot", {}, ctx);
        if (result.mime !== "image/png" || !result.data) {
          throw new Error("invalid screenshot payload");
        }
        const meta = [
          `screenshot captured (${result.width ?? "?"}x${result.height ?? "?"})`,
        ].join("\n");
        return {
          text: meta,
          images: [{ data: result.data, mimeType: "image/png" }],
        };
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_console",
          description:
            "Read recent console output from the desktop app browser pane; use clear=true to reset logs first.",
          parameters: {
            type: "object",
            properties: {
              clear: { type: "boolean" },
            },
          },
        },
      },
      requiresPermission: false,
      run: async (args, ctx) => {
        const result = await request<BrowserConsoleResult>("console", { clear: readBoolean(args, "clear") }, ctx);
        const entries = result.entries ?? [];
        const errors = result.errors ?? [];
        return truncate(
          `${formatConsoleEntries("entries", entries)}\n\n${formatConsoleEntries("errors", errors)}`,
          SNAPSHOT_TEXT_LIMIT,
        );
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_eval",
          description:
            "Run JavaScript in the active desktop app browser pane tab (approval required).",
          parameters: {
            type: "object",
            properties: {
              expression: { type: "string" },
            },
            required: ["expression"],
          },
        },
      },
      requiresPermission: true,
      run: async (args, ctx) => {
        const expression = readString(args, "expression");
        if (!expression) {
          throw new Error("expression is required");
        }
        const result = await request<{ value: string }>("eval", { expression }, ctx);
        return `value: ${result.value ?? ""}`;
      },
    },
    {
      schema: {
        type: "function",
        function: {
          name: "browser_tabs",
          description:
            "List tabs in the desktop app browser pane and show which tab is active.",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      },
      requiresPermission: false,
      run: async (_args, ctx) => {
        const result = await request<{ tabs?: BrowserTab[] }>("tabs", {}, ctx);
        const tabs = result.tabs ?? [];
        if (tabs.length === 0) {
          return "(no tabs)";
        }
        return tabs
          .map((tab) => `${tab.active ? "*" : " "} [${tab.id}] ${tab.title || "(untitled)"} — ${tab.url}`)
          .join("\n");
      },
    },
  ];
}
