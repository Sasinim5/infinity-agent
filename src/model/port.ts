export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type JsonSchema = {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: string[];
};

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

export interface ImageContent {
  /** base64-encoded image data (no data: prefix). */
  data: string;
  mimeType: string;
}

export type ChatMessage =
  | {
      role: "system" | "user";
      content: string;
      /** Attached images (vision); adapters map them to each API's format. */
      images?: ImageContent[];
      /** Internal: the tool call that produced `images`; never sent to providers. */
      image_tool_call_id?: string;
    }
  | {
      role: "assistant";
      content: string;
      reasoning_content?: string;
      tool_calls?: ChatToolCall[];
      anthropic_content?: Array<Record<string, unknown>>;
    }
  | {
      role: "tool";
      content: string;
      tool_call_id: string;
    };

export interface Usage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export type StreamEvent =
  | { type: "content"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "usage"; usage: Usage }
  | {
      type: "done";
      finishReason?: string | null;
      providerData?: {
        anthropic_content?: Array<Record<string, unknown>>;
      };
    };

export interface ChatOptions {
  signal?: AbortSignal;
  temperature?: number;
  tools?: ChatToolDefinition[];
  reasoningEffort?: string;
  maxTokens?: number;
}

export interface CompleteResult {
  text: string;
  usage?: Usage;
}

export interface ModelPort {
  readonly modelName: string;
  readonly available: boolean;
  /** Whether this model accepts image input; unknown models report false and
      image content is replaced with a text note before sending. */
  readonly supportsVision?: boolean;
  chat(messages: ChatMessage[], opts?: ChatOptions): AsyncIterable<StreamEvent>;
  complete(messages: ChatMessage[], opts?: ChatOptions): Promise<CompleteResult>;
}
