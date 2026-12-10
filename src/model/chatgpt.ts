/**
 * ChatGPT (OpenAI Codex subscription) provider.
 *
 * Auth: OAuth PKCE against auth.openai.com (public Codex CLI client id,
 * loopback callback on fixed port 1455). The resulting OAuth credential is
 * stored as the provider's key material in the CredentialStore pool.
 *
 * API: https://chatgpt.com/backend-api/codex/responses — the Codex backend
 * speaks the OpenAI Responses API (SSE-only, store=false) and requires the
 * chatgpt-account-id header extracted from the access-token JWT.
 */
import { fetchWithRetry } from "./retry";
import type {
  ChatMessage,
  ChatOptions,
  CompleteResult,
  ModelPort,
  StreamEvent,
  Usage,
} from "./port";
import {
  parseOAuthCredential,
  refreshOAuthTokens,
  serializeOAuthCredential,
  type OAuthCredential,
  type OAuthFlowConfig,
} from "./oauth";
import { iterateSSE, truncateForError } from "./sse";
import { extractCachedInputTokens } from "./usageCache";

const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex";
const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token";
/** Public OAuth client id of the official Codex CLI (installed app). */
const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export const CHATGPT_OAUTH_FLOW: OAuthFlowConfig = {
  clientId: CHATGPT_CLIENT_ID,
  authorizeUrl: "https://auth.openai.com/oauth/authorize",
  tokenUrl: CHATGPT_TOKEN_URL,
  scopes: ["openid", "profile", "email", "offline_access"],
  redirectPath: "/auth/callback",
  fixedPort: 1455,
  tokenEncoding: "json",
  extraAuthorizeParams: {
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
  },
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

function accountIdFromToken(accessToken: string): string | null {
  const payload = decodeJwtPayload(accessToken);
  const auth = payload?.["https://api.openai.com/auth"];
  if (auth && typeof auth === "object") {
    const id = (auth as Record<string, unknown>).chatgpt_account_id;
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  return null;
}

function buildResponsesBody(
  model: string,
  messages: ChatMessage[],
  opts?: ChatOptions,
): Record<string, unknown> {
  const instructions: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === "system") {
      instructions.push(message.content);
      continue;
    }
    if (message.role === "user") {
      input.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: message.content }],
      });
      continue;
    }
    if (message.role === "assistant") {
      if (message.content) {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: message.content }],
        });
      }
      for (const call of message.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: message.content,
      });
    }
  }
  const body: Record<string, unknown> = {
    model,
    input,
    stream: true,
    store: false,
    include: [],
  };
  const joined = instructions.join("\n\n").trim();
  if (joined) {
    body.instructions = joined;
  }
  if (opts?.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map((tool) => ({
      type: "function",
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    }));
    body.tool_choice = "auto";
  }
  if (opts?.reasoningEffort) {
    body.reasoning = { effort: opts.reasoningEffort };
  }
  if (typeof opts?.maxTokens === "number" && opts.maxTokens > 0) {
    body.max_output_tokens = Math.floor(opts.maxTokens);
  }
  return body;
}

interface ResponsesUsage {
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

function mapUsage(raw: ResponsesUsage | undefined): Usage | undefined {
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

export class ChatGPTModel implements ModelPort {
  private cred: OAuthCredential;
  private readonly model: string;
  private readonly proxyURL: string | null;
  private readonly onUpdate?: (material: string) => void;

  constructor(options: {
    credential: string;
    model: string;
    proxyURL?: string | null;
    onUpdate?: (material: string) => void;
  }) {
    const cred = parseOAuthCredential(options.credential);
    if (!cred) {
      throw new Error("chatgpt: key is not an OAuth credential — log in again");
    }
    this.cred = cred;
    this.model = options.model;
    this.proxyURL = options.proxyURL ?? null;
    this.onUpdate = options.onUpdate;
  }

  get modelName(): string {
    return this.model;
  }

  get available(): boolean {
    return this.cred.access.length > 0 && this.cred.refresh.length > 0;
  }

  private async accessToken(): Promise<string> {
    if (this.cred.expiresAt > Date.now() + 60_000) {
      return this.cred.access;
    }
    this.cred = await refreshOAuthTokens(
      {
        tokenUrl: CHATGPT_TOKEN_URL,
        tokenEncoding: "json",
        clientId: CHATGPT_CLIENT_ID,
        proxyURL: this.proxyURL,
      },
      this.cred,
    );
    this.onUpdate?.(serializeOAuthCredential(this.cred));
    return this.cred.access;
  }

  private async postResponses(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const access = await this.accessToken();
    const accountId = this.cred.accountId ?? accountIdFromToken(access);
    if (accountId && !this.cred.accountId) {
      this.cred.accountId = accountId;
      this.onUpdate?.(serializeOAuthCredential(this.cred));
    }
    const response = await fetchWithRetry(() =>
      fetch(`${CHATGPT_BASE_URL}/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${access}`,
          accept: "text/event-stream",
          "OpenAI-Beta": "responses=experimental",
          originator: "codex_cli_rs",
          ...(accountId ? { "chatgpt-account-id": accountId } : {}),
        },
        body: JSON.stringify(body),
        signal,
        ...(this.proxyURL ? { proxy: this.proxyURL } : {}),
      }),
    );
    if (!response.ok) {
      const text = await response.text().catch(() => "<unreadable body>");
      throw new Error(`chatgpt ${response.status}: ${truncateForError(text)}`);
    }
    return response;
  }

  async *chat(messages: ChatMessage[], opts?: ChatOptions): AsyncIterable<StreamEvent> {
    const response = await this.postResponses(buildResponsesBody(this.model, messages, opts), opts?.signal);
    if (!response.body) {
      throw new Error("chatgpt: empty response body");
    }
    let sawDone = false;
    for await (const event of iterateSSE(response.body)) {
      if (event.data === "[DONE]") {
        break;
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = (typeof payload.type === "string" ? payload.type : event.event) ?? "";
      if (type === "response.output_text.delta") {
        const delta = payload.delta;
        if (typeof delta === "string" && delta.length > 0) {
          yield { type: "content", text: delta };
        }
        continue;
      }
      if (type === "response.reasoning_summary_text.delta") {
        const delta = payload.delta;
        if (typeof delta === "string" && delta.length > 0) {
          yield { type: "reasoning", text: delta };
        }
        continue;
      }
      if (type === "response.output_item.done") {
        const item = payload.item as Record<string, unknown> | undefined;
        if (item && item.type === "function_call") {
          yield {
            type: "tool_call",
            id: typeof item.call_id === "string" ? item.call_id : `call_${Date.now()}`,
            name: typeof item.name === "string" ? item.name : "",
            arguments: typeof item.arguments === "string" ? item.arguments : "",
          };
        }
        continue;
      }
      if (type === "response.completed") {
        const resp = payload.response as Record<string, unknown> | undefined;
        const usage = mapUsage(resp?.usage as ResponsesUsage | undefined);
        if (usage) {
          yield { type: "usage", usage };
        }
        sawDone = true;
        yield { type: "done", finishReason: "stop" };
        continue;
      }
      if (type === "response.failed" || type === "error") {
        const resp = payload.response as Record<string, unknown> | undefined;
        const error = (resp?.error ?? payload.error) as Record<string, unknown> | undefined;
        const message =
          (error && typeof error.message === "string" && error.message) ||
          `chatgpt stream ${type}`;
        throw new Error(message);
      }
    }
    if (!sawDone) {
      yield { type: "done", finishReason: null };
    }
  }

  async complete(messages: ChatMessage[], opts?: ChatOptions): Promise<CompleteResult> {
    // The Codex backend is SSE-only; accumulate a non-streaming result.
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
