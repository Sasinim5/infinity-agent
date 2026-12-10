import type {
  ChatMessage,
  ChatOptions,
  CompleteResult,
  ModelPort,
  StreamEvent,
  Usage,
} from "./port";
import { fetchWithRetry } from "./retry";
import { extractCachedInputTokens } from "./usageCache";

interface OpenAICompatOptions {
  baseURL: string;
  apiKeyEnvName: string;
  apiKey: string | null;
  model: string;
  headers?: Record<string, string>;
  temperature?: number;
  reasoningEffort?: string;
  maxOutput?: number;
  proxyURL?: string | null;
  vision?: boolean;
}

interface ChatChoiceDeltaToolCall {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface ChatChoiceDelta {
  content?: string;
  reasoning_content?: string;
  tool_calls?: ChatChoiceDeltaToolCall[];
}

interface ChatChoice {
  delta?: ChatChoiceDelta;
  finish_reason?: string | null;
}

interface ChatChunk {
  choices?: ChatChoice[];
  usage?: OpenAICompatUsage;
}

interface OpenAICompatUsage {
  prompt_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  input_tokens_details?: {
    cached_tokens?: number;
  };
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  cached_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
  emitted: boolean;
}

function mapUsage(raw: ChatChunk["usage"]): Usage | undefined {
  if (!raw) {
    return undefined;
  }
  return {
    inputTokens: raw.prompt_tokens,
    cachedInputTokens: extractCachedInputTokens(raw),
    outputTokens: raw.completion_tokens,
    totalTokens: raw.total_tokens,
  };
}

function buildUrl(baseURL: string): string {
  return baseURL.replace(/\/+$/, "") + "/chat/completions";
}

function truncateText(value: string, max = 800): string {
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, max)}...`;
}

export async function readErrorBody(resp: Response): Promise<string> {
  try {
    return truncateText(await resp.text());
  } catch {
    return "<unable to read response body>";
  }
}

export function parseSSEChunk(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("data:")) {
      continue;
    }
    dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) {
    return [];
  }
  return [dataLines.join("\n")];
}

export function findSSEBoundary(buffer: string): { index: number; width: number } | null {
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

function toApiMessages(messages: ChatMessage[], vision: boolean): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if ((message.role === "user" || message.role === "system") && message.images?.length) {
      if (!vision) {
        return {
          role: message.role,
          content: `${message.content}\n[${message.images.length} image(s) omitted: this model has no vision support]`,
        };
      }
      return {
        role: message.role,
        content: [
          { type: "text", text: message.content },
          ...message.images.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
          })),
        ],
      };
    }
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content,
        reasoning_content: message.reasoning_content,
        tool_calls: message.tool_calls,
      };
    }
    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.tool_call_id,
      };
    }
    return {
      role: message.role,
      content: message.content,
    };
  });
}

function makeRequestBody(
  model: string,
  messages: ChatMessage[],
  stream: boolean,
  options?: {
    temperature?: number;
    tools?: ChatOptions["tools"];
    reasoningEffort?: string;
    maxTokens?: number;
    vision?: boolean;
  },
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model,
    messages: toApiMessages(messages, options?.vision === true),
    stream,
  };
  if (stream) {
    payload.stream_options = { include_usage: true };
  }
  if (typeof options?.temperature === "number") {
    payload.temperature = options.temperature;
  }
  if (options?.tools && options.tools.length > 0) {
    payload.tools = options.tools;
  }
  if (options?.reasoningEffort) {
    payload.reasoning_effort = options.reasoningEffort;
  }
  if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
    payload.max_tokens = Math.floor(options.maxTokens);
  }
  return payload;
}

function parseToolCalls(
  deltaCalls: ChatChoiceDeltaToolCall[] | undefined,
  state: Map<number, ToolCallAccumulator>,
): void {
  if (!deltaCalls || deltaCalls.length === 0) {
    return;
  }
  for (const deltaCall of deltaCalls) {
    const index = typeof deltaCall.index === "number" ? deltaCall.index : 0;
    const current =
      state.get(index) ??
      ({
        id: "",
        name: "",
        arguments: "",
        emitted: false,
      } satisfies ToolCallAccumulator);
    if (typeof deltaCall.id === "string" && deltaCall.id.length > 0) {
      current.id = deltaCall.id;
    }
    const functionInfo = deltaCall.function;
    if (functionInfo) {
      if (typeof functionInfo.name === "string" && functionInfo.name.length > 0) {
        current.name += functionInfo.name;
      }
      if (
        typeof functionInfo.arguments === "string" &&
        functionInfo.arguments.length > 0
      ) {
        current.arguments += functionInfo.arguments;
      }
    }
    state.set(index, current);
  }
}

function emitCompletedToolCalls(state: Map<number, ToolCallAccumulator>): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const entry of state.values()) {
    if (entry.emitted) {
      continue;
    }
    if (!entry.id || !entry.name) {
      continue;
    }
    entry.emitted = true;
    events.push({
      type: "tool_call",
      id: entry.id,
      name: entry.name,
      arguments: entry.arguments,
    });
  }
  return events;
}

export class OpenAICompatModel implements ModelPort {
  private readonly options: OpenAICompatOptions;

  constructor(options: OpenAICompatOptions) {
    this.options = options;
  }

  get modelName(): string {
    return this.options.model;
  }

  get supportsVision(): boolean {
    return this.options.vision === true;
  }

  get available(): boolean {
    if (this.options.apiKeyEnvName === "") {
      return true;
    }
    return Boolean(this.options.apiKey);
  }

  async *chat(
    messages: ChatMessage[],
    opts?: ChatOptions,
  ): AsyncIterable<StreamEvent> {
    if (!this.options.apiKey && this.options.apiKeyEnvName !== "") {
      throw new Error(
        `Missing API key: environment variable ${this.options.apiKeyEnvName} is not set.`,
      );
    }
    const body = makeRequestBody(
      this.options.model,
      messages,
      true,
      {
        temperature: opts?.temperature ?? this.options.temperature,
        tools: opts?.tools,
        reasoningEffort: opts?.reasoningEffort ?? this.options.reasoningEffort,
        maxTokens: opts?.maxTokens ?? this.options.maxOutput,
        vision: this.options.vision,
      },
    );
    const response = await fetchWithRetry(async () =>
      fetch(buildUrl(this.options.baseURL), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...(this.options.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: opts?.signal,
        ...(this.options.proxyURL ? { proxy: this.options.proxyURL } : {}),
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
    let donePayloadSeen = false;
    let finishReason: string | null = null;
    const toolCalls = new Map<number, ToolCallAccumulator>();
    const processEventText = (
      eventText: string,
    ): { done: boolean; events: StreamEvent[] } => {
      const events: StreamEvent[] = [];
      const payloads = parseSSEChunk(eventText);
      for (const payload of payloads) {
        if (payload === "[DONE]") {
          return { done: true, events };
        }
        let parsed: ChatChunk | null = null;
        try {
          parsed = JSON.parse(payload) as ChatChunk;
        } catch {
          continue;
        }
        const choice = parsed.choices?.[0];
        const delta = choice?.delta;
        if (delta?.content) {
          events.push({ type: "content", text: delta.content });
        }
        if (delta?.reasoning_content) {
          events.push({ type: "reasoning", text: delta.reasoning_content });
        }
        parseToolCalls(delta?.tool_calls, toolCalls);
        const usage = mapUsage(parsed.usage);
        if (usage) {
          events.push({ type: "usage", usage });
        }
        if (typeof choice?.finish_reason !== "undefined") {
          finishReason = choice.finish_reason ?? null;
          if (choice.finish_reason === "tool_calls") {
            events.push(...emitCompletedToolCalls(toolCalls));
          }
        }
      }
      return { done: false, events };
    };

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
          const processed = processEventText(eventText);
          for (const event of processed.events) {
            yield event;
          }
          if (processed.done) {
            donePayloadSeen = true;
            break;
          }
          boundary = findSSEBoundary(buffer);
        }
        if (donePayloadSeen) {
          break;
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    buffer += decoder.decode();
    if (!donePayloadSeen) {
      let boundary = findSSEBoundary(buffer);
      while (boundary) {
        const eventText = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.width);
        const processed = processEventText(eventText);
        for (const event of processed.events) {
          yield event;
        }
        if (processed.done) {
          donePayloadSeen = true;
          break;
        }
        boundary = findSSEBoundary(buffer);
      }
      if (!donePayloadSeen) {
        const trailingEvent = buffer.trim();
        if (trailingEvent) {
          const processed = processEventText(trailingEvent);
          for (const event of processed.events) {
            yield event;
          }
          if (processed.done) {
            donePayloadSeen = true;
          }
        }
      }
    }

    for (const event of emitCompletedToolCalls(toolCalls)) {
      yield event;
    }
    yield { type: "done", finishReason };
  }

  async complete(
    messages: ChatMessage[],
    opts?: ChatOptions,
  ): Promise<CompleteResult> {
    if (!this.options.apiKey && this.options.apiKeyEnvName !== "") {
      throw new Error(
        `Missing API key: environment variable ${this.options.apiKeyEnvName} is not set.`,
      );
    }
    const body = makeRequestBody(
      this.options.model,
      messages,
      false,
      {
        temperature: opts?.temperature ?? this.options.temperature,
        reasoningEffort: opts?.reasoningEffort ?? this.options.reasoningEffort,
        maxTokens: opts?.maxTokens ?? this.options.maxOutput,
        vision: this.options.vision,
      },
    );
    const response = await fetchWithRetry(async () =>
      fetch(buildUrl(this.options.baseURL), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...(this.options.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: opts?.signal,
        ...(this.options.proxyURL ? { proxy: this.options.proxyURL } : {}),
      }),
    );
    if (!response.ok) {
      const bodyText = await readErrorBody(response);
      throw new Error(
        `Model request failed (${response.status} ${response.statusText}): ${bodyText}`,
      );
    }
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: OpenAICompatUsage;
    };
    return {
      text: payload.choices?.[0]?.message?.content ?? "",
      usage: mapUsage(payload.usage),
    };
  }
}
