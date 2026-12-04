/**
 * GitHub Copilot provider: OAuth Device Flow authentication + Copilot session
 * tokens + OpenAI-compatible chat against api.githubcopilot.com.
 *
 * Flow: startDeviceFlow() -> user enters userCode at github.com/login/device ->
 * pollDeviceFlow() returns the OAuth token -> CopilotModel exchanges it for
 * short-lived Copilot session tokens (auto-refreshed) and chats via the
 * OpenAI-compatible adapter.
 */
import { OpenAICompatModel } from "./openai-compat";
import type { ChatMessage, ChatOptions, CompleteResult, ModelPort, StreamEvent } from "./port";

const DEVICE_CODE_URL = "https://github.com/login/device/code";
const ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const COPILOT_BASE_URL = "https://api.githubcopilot.com";
/** Public OAuth client id of the GitHub Copilot CLI (device flow needs no secret). */
const COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";

const COPILOT_HEADERS: Record<string, string> = {
  "Copilot-Integration-Id": "vscode-chat",
  "Editor-Version": "vscode/1.95.0",
  "Editor-Plugin-Version": "copilot-chat/0.22.0",
  "Openai-Intent": "conversation-panel",
  "Openai-Organization": "github-copilot",
};

export interface DeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

async function postJson(url: string, body: unknown, proxyURL?: string | null): Promise<Record<string, unknown>> {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    ...(proxyURL ? { proxy: proxyURL } : {}),
  });
  const text = await resp.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`github responded ${resp.status}: ${text.slice(0, 200)}`);
  }
}

export async function startDeviceFlow(proxyURL?: string | null): Promise<DeviceFlowStart> {
  const data = await postJson(
    DEVICE_CODE_URL,
    { client_id: COPILOT_CLIENT_ID, scope: "read:user" },
    proxyURL,
  );
  if (typeof data.device_code !== "string" || typeof data.user_code !== "string") {
    throw new Error(`device flow failed: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: typeof data.verification_uri === "string" ? data.verification_uri : "https://github.com/login/device",
    interval: typeof data.interval === "number" ? data.interval : 5,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 900,
  };
}

export type DevicePollResult =
  | { status: "pending" }
  | { status: "done"; oauthToken: string }
  | { status: "expired" }
  | { status: "denied" }
  | { status: "error"; message: string };

export async function pollDeviceFlowOnce(deviceCode: string, proxyURL?: string | null): Promise<DevicePollResult> {
  const data = await postJson(
    ACCESS_TOKEN_URL,
    {
      client_id: COPILOT_CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
    proxyURL,
  );
  if (typeof data.access_token === "string" && data.access_token) {
    return { status: "done", oauthToken: data.access_token };
  }
  const error = typeof data.error === "string" ? data.error : "";
  if (error === "authorization_pending") {
    return { status: "pending" };
  }
  if (error === "expired_token") {
    return { status: "expired" };
  }
  if (error === "access_denied") {
    return { status: "denied" };
  }
  return { status: "error", message: error || JSON.stringify(data).slice(0, 200) };
}

interface CopilotSession {
  token: string;
  expiresAt: number;
}

export class CopilotModel implements ModelPort {
  private readonly oauthToken: string;
  private readonly model: string;
  private readonly proxyURL: string | null;
  private readonly temperature?: number;
  private session: CopilotSession | null = null;

  constructor(options: {
    oauthToken: string;
    model: string;
    proxyURL?: string | null;
    temperature?: number;
  }) {
    this.oauthToken = options.oauthToken;
    this.model = options.model;
    this.proxyURL = options.proxyURL ?? null;
    this.temperature = options.temperature;
  }

  get modelName(): string {
    return this.model;
  }

  get available(): boolean {
    return this.oauthToken.length > 0;
  }

  private async getSessionToken(): Promise<string> {
    if (this.session && this.session.expiresAt > Date.now() + 5 * 60 * 1000) {
      return this.session.token;
    }
    const resp = await fetch(COPILOT_TOKEN_URL, {
      headers: {
        authorization: `token ${this.oauthToken}`,
        accept: "application/json",
        "user-agent": "infinity-agent/0.1",
      },
      ...(this.proxyURL ? { proxy: this.proxyURL } : {}),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`copilot token exchange failed (${resp.status}): ${text.slice(0, 200)}`);
    }
    const data = (await resp.json()) as { token?: string; expires_at?: string };
    if (!data.token || !data.expires_at) {
      throw new Error("copilot token exchange returned no token");
    }
    this.session = { token: data.token, expiresAt: new Date(data.expires_at).getTime() };
    return data.token;
  }

  private async client(): Promise<OpenAICompatModel> {
    const sessionToken = await this.getSessionToken();
    return new OpenAICompatModel({
      baseURL: COPILOT_BASE_URL,
      apiKeyEnvName: "GITHUB_COPILOT_OAUTH",
      apiKey: sessionToken,
      model: this.model,
      headers: COPILOT_HEADERS,
      temperature: this.temperature,
      proxyURL: this.proxyURL,
    });
  }

  async *chat(messages: ChatMessage[], opts?: ChatOptions): AsyncIterable<StreamEvent> {
    const client = await this.client();
    yield* client.chat(messages, opts);
  }

  async complete(messages: ChatMessage[], opts?: ChatOptions): Promise<CompleteResult> {
    const client = await this.client();
    return client.complete(messages, opts);
  }
}
