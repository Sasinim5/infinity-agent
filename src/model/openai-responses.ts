/**
 * OpenAI Responses API adapter (POST {baseURL}/responses).
 *
 * Needed for models that Copilot serves only on the Responses API
 * (GPT-5/6 series, Grok, MAI flashes) — they reject /chat/completions with
 * `unsupported_api_for_model`. Message/tool mapping:
 *   system -> developer message, assistant tool_calls -> function_call items,
 *   tool results -> function_call_output items, tools -> flattened function tools.
 * complete() aggregates the streaming chat() path (Copilot's non-stream usage
 * payload is less consistent than the `response.completed` event).
 */
import type {
  ChatMessage,
  ChatOptions,
  CompleteResult,
  ModelPort,
  StreamEvent,
  Usage,
} from "./port";
import { fetchWithRetry } from "./retry";
import { findSSEBoundary, parseSSEChunk, readErrorBody } from "./openai-compat";
import { extractCachedInputTokens } from "./usageCache";

interface OpenAIResponsesOptions {
  baseURL: string;
  apiKey: string | null;
  model: string;
  headers?: Record<string, string>;
  temperature?: number;
  reasoningEffort?: string;
  maxOutput?: number;
  proxyURL?: string | null;
  vision?: boolean;
}

interface ResponsesStreamEvent {
  type?: string;
  delta?: string;
  item?: {
    type?: string;
    id?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
  };
  response?: {
    status?: string;
    error?: { code?: string; message?: string } | null;
    usage?: {
      input_tokens?: number;
      prompt_tokens_details?: {
        cached_tokens?: number;
      };
      input_tokens_details?: {
        cached_tokens?: number;
      };
      prompt_cache_hit_tokens?: number;
      prompt_cache_miss_tokens?: number;
      cached_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
    };
  };
  code?: string;
  message?: string;
}

function buildUrl(baseURL: string): string {
  return baseURL.replace(/\/+$/, "") + "/responses";
}

function toResponsesInput(messages: ChatMessage[], vision: boolean): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        items.push({ type: "message", role: "developer", content: message.content });
        break;
      case "user":
        if (message.images?.length && !vision) {
          items.push({
            type: "message",
            role: "user",
            content: `${message.content}\n[${message.images.length} image(s) omitted: this model has no vision support]`,
          });
        } else if (message.images?.length) {
          items.push({
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: message.content },
              ...message.images.map((img) => ({
                type: "input_image",
                image_url: `data:${img.mimeType};base64,${img.data}`,
              })),
            ],
          });
        } else {
          items.push({ type: "message", role: "user", content: message.content });
        }
        break;
      case "assistant": {
        if (message.content) {
          items.push({ type: "message", role: "assistant", content: message.content });
        }
        for (const call of message.tool_calls ?? []) {
          items.push({
            type: "function_call",
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          });
        }
        break;
      }
      case "tool":
        items.push({
          type: "function_call_output",
          call_id: message.tool_call_id,
          output: message.content,
        });
        break;
    }
  }
  return items;
}

function toResponsesTools(
  tools: ChatOptions["tools"],
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }
  return tools.map((tool) => ({
    type: "function",
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }));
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
    input: toResponsesInput(messages, options?.vision === true),
    stream,
    store: false,
  };
  const tools = toResponsesTools(options?.tools);
  if (tools) {
    payload.tools = tools;
  }
  if (typeof options?.temperature === "number") {
    payload.temperature = options.temperature;
  }
  if (options?.reasoningEffort) {
    payload.reasoning = { effort: options.reasoningEffort };
  }
  if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
    payload.max_output_tokens = Math.floor(options.maxTokens);
  }
  return payload;
}

function mapUsage(
  raw:
    | {
        input_tokens?: number;
        prompt_tokens_details?: {
          cached_tokens?: number;
        };
        input_tokens_details?: {
          cached_tokens?: number;
        };
        prompt_cache_hit_tokens?: number;
        prompt_cache_miss_tokens?: number;
        cached_tokens?: number;
        output_tokens?: number;
        total_tokens?: number;
      }
    | undefined,
): Usage | undefined {
  if (!raw) {
    return undefined;
  }
  return {
    inputTokens: raw.input_tokens,
    cachedInputTokens: extractCachedInputTokens(raw),
    outputTokens: raw.output_tokens,
    totalTokens: raw.total_tokens,
  };
}

export class OpenAIResponsesModel implements ModelPort {
  private readonly options: OpenAIResponsesOptions;

  constructor(options: OpenAIResponsesOptions) {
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
      throw new Error("Missing API key for Responses API model.");
    }
    const body = makeRequestBody(this.options.model, messages, true, {
      temperature: opts?.temperature ?? this.options.temperature,
      tools: opts?.tools,
      reasoningEffort: opts?.reasoningEffort ?? this.options.reasoningEffort,
      maxTokens: opts?.maxTokens ?? this.options.maxOutput,
      vision: this.options.vision,
    });
    const response = await fetchWithRetry(async () =>
      fetch(buildUrl(this.options.baseURL), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.options.apiKey}`,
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
    let completed = false;
    let finishReason: string | null = null;
    const processEventText = (eventText: string): StreamEvent[] => {
      const events: StreamEvent[] = [];
      for (const payload of parseSSEChunk(eventText)) {
        let parsed: ResponsesStreamEvent | null = null;
        try {
          parsed = JSON.parse(payload) as ResponsesStreamEvent;
        } catch {
          continue;
        }
        switch (parsed.type) {
          case "response.output_text.delta":
            if (typeof parsed.delta === "string" && parsed.delta.length > 0) {
              events.push({ type: "content", text: parsed.delta });
            }
            break;
          case "response.reasoning_summary_text.delta":
          case "response.reasoning_text.delta":
            if (typeof parsed.delta === "string" && parsed.delta.length > 0) {
              events.push({ type: "reasoning", text: parsed.delta });
            }
            break;
          case "response.output_item.done": {
            const item = parsed.item;
            if (item?.type === "function_call") {
              const id = item.call_id ?? item.id ?? "";
              if (id && item.name) {
                events.push({
                  type: "tool_call",
                  id,
                  name: item.name,
                  arguments: item.arguments ?? "",
                });
              }
            }
            break;
          }
          case "response.completed":
          case "response.incomplete": {
            completed = true;
            finishReason = parsed.response?.status ?? null;
            const usage = mapUsage(parsed.response?.usage);
            if (usage) {
              events.push({ type: "usage", usage });
            }
            break;
          }
          case "response.failed": {
            const detail =
              parsed.response?.error?.message ?? parsed.response?.error?.code ?? "unknown";
            throw new Error(`Responses API request failed: ${detail}`);
          }
          case "error":
            throw new Error(
              `Responses API stream error: ${parsed.message ?? parsed.code ?? "unknown"}`,
            );
          default:
            break;
        }
      }
      return events;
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
          for (const event of processEventText(eventText)) {
            yield event;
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

    buffer += decoder.decode();
    const trailing = buffer.trim();
    if (trailing) {
      for (const event of processEventText(trailing)) {
        yield event;
      }
    }
    if (!completed) {
      finishReason = finishReason ?? "stream_closed";
    }
    yield { type: "done", finishReason };
  }

  async complete(
    messages: ChatMessage[],
    opts?: ChatOptions,
  ): Promise<CompleteResult> {
    let text = "";
    let usage: Usage | undefined;
    for await (const event of this.chat(messages, { ...opts, tools: undefined })) {
      if (event.type === "content") {
        text += event.text;
      } else if (event.type === "usage") {
        usage = event.usage;
      }
    }
    return { text, usage };
  }
}
