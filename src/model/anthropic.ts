import type {
  ChatMessage,
  ChatOptions,
  CompleteResult,
  ModelPort,
  StreamEvent,
  Usage,
} from "./port";
import { fetchWithRetry } from "./retry";

interface AnthropicOptions {
  baseURL: string;
  apiKeyEnvName: string;
  apiKey: string | null;
  model: string;
  headers?: Record<string, string>;
  temperature?: number;
  maxOutput?: number;
  vision?: boolean;
}

interface BlockState {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input_json?: string;
}

const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;

function buildUrl(baseURL: string): string {
  return baseURL.replace(/\/+$/, "") + "/messages";
}

function truncateText(value: string, max = 800): string {
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, max)}...`;
}

async function readErrorBody(resp: Response): Promise<string> {
  try {
    return truncateText(await resp.text());
  } catch {
    return "<unable to read response body>";
  }
}

function findSSEBoundary(buffer: string): { index: number; width: number } | null {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) {
    return null;
  }
  if (lf >= 0 && (crlf < 0 || lf < crlf)) {
    return { index: lf, width: 2 };
  }
  return { index: crlf, width: 4 };
}

function parseSSEEvent(raw: string): { event: string | null; data: string } | null {
  const lines = raw.split(/\r?\n/);
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  return {
    event,
    data: dataLines.join("\n"),
  };
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseToolArguments(value: string): string {
  const parsed = safeParseJson(value);
  if (parsed && typeof parsed === "object") {
    return JSON.stringify(parsed);
  }
  return "{}";
}

function toAnthropicMessages(messages: ChatMessage[], vision: boolean): {
  system: Array<Record<string, unknown>>;
  messages: Array<{ role: "user" | "assistant"; content: unknown }>;
} {
  const systemTextBlocks: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  const append = (role: "user" | "assistant", content: unknown): void => {
    const last = out[out.length - 1];
    if (
      role === "assistant" &&
      Array.isArray(content) &&
      content.some(
        (block) =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "thinking",
      )
    ) {
      out.push({ role, content });
      return;
    }
    if (!last || last.role !== role) {
      out.push({ role, content });
      return;
    }
    if (Array.isArray(last.content) && Array.isArray(content)) {
      last.content = [...last.content, ...content];
      return;
    }
    if (Array.isArray(last.content) && typeof content === "string" && content) {
      last.content = [...last.content, { type: "text", text: content }];
      return;
    }
    if (typeof last.content === "string" && typeof content === "string") {
      last.content = `${last.content}\n${content}`;
      return;
    }
    if (typeof last.content === "string") {
      last.content = [{ type: "text", text: last.content }];
    }
    if (Array.isArray(last.content) && typeof content === "string" && !content) {
      return;
    }
    if (Array.isArray(last.content)) {
      last.content = [...last.content, ...(Array.isArray(content) ? content : [])];
    }
  };
  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.trim().length > 0) {
        systemTextBlocks.push(message.content);
      }
      continue;
    }
    if (message.role === "user") {
      if (message.images?.length && !vision) {
        append("user", [
          {
            type: "text",
            text: `${message.content}\n[${message.images.length} image(s) omitted: this model has no vision support]`,
          },
        ]);
        continue;
      }
      const blocks: Array<Record<string, unknown>> = [{ type: "text", text: message.content }];
      for (const img of message.images ?? []) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.data },
        });
      }
      append("user", blocks);
      continue;
    }
    if (message.role === "assistant") {
      if (message.anthropic_content && message.anthropic_content.length > 0) {
        append("assistant", message.anthropic_content);
        continue;
      }
      const blocks: Array<Record<string, unknown>> = [];
      if (message.content) {
        blocks.push({ type: "text", text: message.content });
      }
      for (const call of message.tool_calls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(call.function.arguments);
        } catch {
          input = {};
        }
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.function.name,
          input,
        });
      }
      append("assistant", blocks.length > 0 ? blocks : "");
      continue;
    }
    if (message.role !== "tool") {
      continue;
    }
    append("user", [
      {
        type: "tool_result",
        tool_use_id: message.tool_call_id,
        content: message.content,
      },
    ]);
  }
  if (out.length > 0 && out[0].role !== "user") {
    out.unshift({
      role: "user",
      content: [
        {
          type: "text",
          text: "",
        },
      ],
    });
  }
  const system = systemTextBlocks.map((text) => ({ type: "text", text }));
  return {
    system,
    messages: out,
  };
}

function isNonEmptyBlock(block: Record<string, unknown>): boolean {
  const type = typeof block.type === "string" ? block.type : "";
  if (type === "text") {
    return typeof block.text === "string" && block.text.trim().length > 0;
  }
  if (type === "tool_result") {
    if (typeof block.content === "string") {
      return block.content.trim().length > 0;
    }
    if (Array.isArray(block.content)) {
      return block.content.length > 0;
    }
    return block.content != null;
  }
  if (type === "thinking") {
    return typeof block.thinking === "string" && block.thinking.trim().length > 0;
  }
  if (type === "image") {
    return Boolean(block.source);
  }
  if (type === "tool_use") {
    return typeof block.id === "string" && block.id.length > 0;
  }
  return true;
}

function isCacheMarkableBlock(block: Record<string, unknown>): boolean {
  const type = typeof block.type === "string" ? block.type : "";
  if (type === "thinking" || type === "redacted_thinking") {
    return false;
  }
  if (type === "text" || type === "tool_use" || type === "tool_result" || type === "image") {
    return true;
  }
  return false;
}

function ensureContentBlocks(content: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(content)) {
    return content.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null,
    );
  }
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  return [];
}

function markLastCacheBreakpoint(blocks: Array<Record<string, unknown>>): boolean {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!isNonEmptyBlock(block)) {
      continue;
    }
    if (!isCacheMarkableBlock(block)) {
      continue;
    }
    block.cache_control = { type: "ephemeral" };
    return true;
  }
  return false;
}

function applyAnthropicCacheBreakpoints(mapped: {
  system: Array<Record<string, unknown>>;
  messages: Array<{ role: "user" | "assistant"; content: unknown }>;
}): void {
  let breakpoints = 0;
  if (
    mapped.system.length > 0 &&
    breakpoints < ANTHROPIC_MAX_CACHE_BREAKPOINTS &&
    markLastCacheBreakpoint(mapped.system)
  ) {
    breakpoints += 1;
  }

  const finalMessageIndex = mapped.messages.length - 1;
  if (finalMessageIndex >= 0) {
    if (mapped.messages[finalMessageIndex].role === "user") {
      for (let i = finalMessageIndex - 1; i >= 0; i--) {
        if (mapped.messages[i].role !== "assistant") {
          continue;
        }
        if (breakpoints >= ANTHROPIC_MAX_CACHE_BREAKPOINTS) {
          break;
        }
        const assistantBlocks = ensureContentBlocks(mapped.messages[i].content);
        if (assistantBlocks.length === 0) {
          continue;
        }
        mapped.messages[i].content = assistantBlocks;
        if (markLastCacheBreakpoint(assistantBlocks)) {
          breakpoints += 1;
        }
        break;
      }
    }

    if (breakpoints < ANTHROPIC_MAX_CACHE_BREAKPOINTS) {
      const finalBlocks = ensureContentBlocks(mapped.messages[finalMessageIndex].content);
      if (finalBlocks.length > 0) {
        mapped.messages[finalMessageIndex].content = finalBlocks;
        if (markLastCacheBreakpoint(finalBlocks)) {
          breakpoints += 1;
        }
      }
    }
  }
}

function normalizeVectorUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const usage = raw as Record<string, unknown>;
  const baseInputTokens =
    typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
  const cacheReadInputTokens =
    typeof usage.cache_read_input_tokens === "number"
      ? usage.cache_read_input_tokens
      : undefined;
  const cacheCreationInputTokens =
    typeof usage.cache_creation_input_tokens === "number"
      ? usage.cache_creation_input_tokens
      : undefined;
  const hasInputComponent =
    typeof baseInputTokens === "number" ||
    typeof cacheReadInputTokens === "number" ||
    typeof cacheCreationInputTokens === "number";
  const inputTokens = hasInputComponent
    ? (baseInputTokens ?? 0) +
      (cacheReadInputTokens ?? 0) +
      (cacheCreationInputTokens ?? 0)
    : undefined;
  const cachedInputTokens =
    typeof cacheReadInputTokens === "number" ? cacheReadInputTokens : undefined;
  const outputTokens =
    typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
  const totalTokens =
    typeof inputTokens === "number" || typeof outputTokens === "number"
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  if (
    typeof inputTokens !== "number" &&
    typeof outputTokens !== "number" &&
    typeof totalTokens !== "number"
  ) {
    return undefined;
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
  };
}

function mergeUsage(current: Usage | undefined, incoming: Usage | undefined): Usage | undefined {
  if (!current) {
    return incoming;
  }
  if (!incoming) {
    return current;
  }
  const inputTokens =
    typeof incoming.inputTokens === "number" ? incoming.inputTokens : current.inputTokens;
  const cachedInputTokens =
    typeof incoming.cachedInputTokens === "number"
      ? incoming.cachedInputTokens
      : current.cachedInputTokens;
  const outputTokens =
    typeof incoming.outputTokens === "number"
      ? incoming.outputTokens
      : current.outputTokens;
  const totalTokens =
    typeof inputTokens === "number" || typeof outputTokens === "number"
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : incoming.totalTokens ?? current.totalTokens;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
  };
}

export class AnthropicModel implements ModelPort {
  private readonly options: AnthropicOptions;

  constructor(options: AnthropicOptions) {
    this.options = options;
  }

  get modelName(): string {
    return this.options.model;
  }

  get supportsVision(): boolean {
    return this.options.vision === true;
  }

  get available(): boolean {
    return Boolean(this.options.apiKey);
  }

  async *chat(
    messages: ChatMessage[],
    opts?: ChatOptions,
  ): AsyncIterable<StreamEvent> {
    if (!this.options.apiKey) {
      throw new Error(
        `Missing API key: environment variable ${this.options.apiKeyEnvName} is not set.`,
      );
    }
    const mapped = toAnthropicMessages(messages, this.options.vision === true);
    applyAnthropicCacheBreakpoints(mapped);
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: mapped.messages,
      max_tokens:
        Math.floor(opts?.maxTokens ?? this.options.maxOutput ?? 8192) || 8192,
      stream: true,
    };
    if (mapped.system.length > 0) {
      body.system = mapped.system;
    }
    if (opts?.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters,
      }));
    }
    if (typeof (opts?.temperature ?? this.options.temperature) === "number") {
      body.temperature = opts?.temperature ?? this.options.temperature;
    }

    const response = await fetchWithRetry(async () =>
      fetch(buildUrl(this.options.baseURL), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": this.options.apiKey ?? "",
          ...(this.options.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: opts?.signal,
      }),
    );
    if (!response.ok) {
      const bodyText = await readErrorBody(response);
      throw new Error(
        `Model request failed (${response.status} ${response.statusText}): ${bodyText}`,
      );
    }
    if (!response.body) {
      throw new Error("Model request failed: response body is empty.");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let finishReason: string | null = null;
    let usage: Usage | undefined;
    const blocks = new Map<number, BlockState>();
    const assistantRawBlocks: Array<Record<string, unknown>> = [];

    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary = findSSEBoundary(buffer);
        while (boundary) {
          const eventText = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.width);
          const parsed = parseSSEEvent(eventText);
          if (!parsed) {
            boundary = findSSEBoundary(buffer);
            continue;
          }
          const payload = safeParseJson(parsed.data);
          if (!payload || typeof payload !== "object") {
            boundary = findSSEBoundary(buffer);
            continue;
          }
          const obj = payload as Record<string, unknown>;
          const type =
            typeof obj.type === "string" ? obj.type : parsed.event ?? "";
          if (type === "message_start") {
            usage = mergeUsage(
              usage,
              normalizeVectorUsage(obj.message && (obj.message as Record<string, unknown>).usage),
            );
            if (usage) {
              yield { type: "usage", usage };
            }
          } else if (type === "content_block_start") {
            const index = typeof obj.index === "number" ? obj.index : -1;
            const block = obj.content_block as Record<string, unknown> | undefined;
            if (index >= 0 && block && typeof block.type === "string") {
              const next: BlockState = { type: block.type };
              if (typeof block.text === "string") {
                next.text = block.text;
              }
              if (typeof block.thinking === "string") {
                next.thinking = block.thinking;
              }
              if (typeof block.signature === "string") {
                next.signature = block.signature;
              }
              if (typeof block.id === "string") {
                next.id = block.id;
              }
              if (typeof block.name === "string") {
                next.name = block.name;
              }
              blocks.set(index, next);
            }
          } else if (type === "content_block_delta") {
            const index = typeof obj.index === "number" ? obj.index : -1;
            const delta = obj.delta as Record<string, unknown> | undefined;
            const state = blocks.get(index);
            if (!delta || !state) {
              boundary = findSSEBoundary(buffer);
              continue;
            }
            const deltaType = typeof delta.type === "string" ? delta.type : "";
            if (deltaType === "text_delta" && typeof delta.text === "string") {
              state.text = (state.text ?? "") + delta.text;
              yield { type: "content", text: delta.text };
            } else if (
              deltaType === "thinking_delta" &&
              typeof delta.thinking === "string"
            ) {
              state.thinking = (state.thinking ?? "") + delta.thinking;
              yield { type: "reasoning", text: delta.thinking };
            } else if (
              deltaType === "input_json_delta" &&
              typeof delta.partial_json === "string"
            ) {
              state.input_json = (state.input_json ?? "") + delta.partial_json;
            }
            if (typeof delta.signature === "string") {
              state.signature = delta.signature;
            }
          } else if (type === "content_block_stop") {
            const index = typeof obj.index === "number" ? obj.index : -1;
            const state = blocks.get(index);
            if (!state) {
              boundary = findSSEBoundary(buffer);
              continue;
            }
            if (state.type === "tool_use" && state.id && state.name) {
              yield {
                type: "tool_call",
                id: state.id,
                name: state.name,
                arguments: parseToolArguments(state.input_json ?? "{}"),
              };
              assistantRawBlocks.push({
                type: "tool_use",
                id: state.id,
                name: state.name,
                input: safeParseJson(state.input_json ?? "{}") ?? {},
              });
            } else if (state.type === "text") {
              assistantRawBlocks.push({
                type: "text",
                text: state.text ?? "",
              });
            } else if (state.type === "thinking") {
              const raw: Record<string, unknown> = {
                type: "thinking",
                thinking: state.thinking ?? "",
              };
              if (state.signature) {
                raw.signature = state.signature;
              }
              assistantRawBlocks.push(raw);
            }
          } else if (type === "message_delta") {
            if (typeof obj.stop_reason === "string" || obj.stop_reason === null) {
              finishReason = obj.stop_reason as string | null;
            }
            const usageMaybe = normalizeVectorUsage(obj.usage);
            if (usageMaybe) {
              usage = mergeUsage(usage, usageMaybe);
              if (usage) {
                yield { type: "usage", usage };
              }
            }
          } else if (type === "message_stop") {
            yield {
              type: "done",
              finishReason,
              providerData: {
                anthropic_content: assistantRawBlocks,
              },
            };
            return;
          }
          boundary = findSSEBoundary(buffer);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    yield {
      type: "done",
      finishReason,
      providerData: {
        anthropic_content: assistantRawBlocks,
      },
    };
  }

  async complete(messages: ChatMessage[], opts?: ChatOptions): Promise<CompleteResult> {
    let text = "";
    let usage: Usage | undefined;
    for await (const event of this.chat(messages, opts)) {
      if (event.type === "content") {
        text += event.text;
      } else if (event.type === "usage") {
        usage = event.usage;
      }
    }
    return { text, usage };
  }
}
