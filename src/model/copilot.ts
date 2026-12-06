/**
 * GitHub Copilot provider: OAuth Device Flow authentication + Copilot session
 * tokens + OpenAI-compatible chat against api.githubcopilot.com.
 *
 * Flow: startDeviceFlow() -> user enters userCode at github.com/login/device ->
 * pollDeviceFlow() returns the OAuth token -> CopilotModel exchanges it for
 * short-lived Copilot session tokens (auto-refreshed) and chats via the
 * OpenAI-compatible adapter.
 */
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OpenAICompatModel } from "./openai-compat";
import { OpenAIResponsesModel } from "./openai-responses";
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

interface CopilotSessionToken {
  token: string;
  expiresAt: number;
  apiBaseURL: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

async function exchangeSessionToken(
  oauthToken: string,
  proxyURL?: string | null,
): Promise<CopilotSessionToken> {
  const resp = await fetch(COPILOT_TOKEN_URL, {
    headers: {
      authorization: `token ${oauthToken}`,
      accept: "application/json",
      "user-agent": "infinity-agent/0.1",
    },
    ...(proxyURL ? { proxy: proxyURL } : {}),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`copilot token exchange failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const data = (await resp.json()) as {
    token?: string;
    expires_at?: string;
    endpoints?: { api?: string };
  };
  if (!data.token || !data.expires_at) {
    throw new Error("copilot token exchange returned no token");
  }
  const apiBaseURL =
    typeof data.endpoints?.api === "string" && data.endpoints.api.length > 0
      ? data.endpoints.api.replace(/\/+$/, "")
      : COPILOT_BASE_URL;
  return { token: data.token, expiresAt: new Date(data.expires_at).getTime(), apiBaseURL };
}

export interface CopilotSubscriptionModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
  vision?: boolean;
  endpoints?: string[];
}

export interface CopilotModelsCache {
  /** Cache schema version; 2 = includes per-model `endpoints`. */
  version: number;
  fetchedAt: string;
  apiBaseURL: string;
  models: CopilotSubscriptionModel[];
}

const COPILOT_MODELS_CACHE_FILE = "github-copilot-models.json";

/** Fetch the models the authenticated Copilot subscription can actually use. */
export async function fetchCopilotModels(
  oauthToken: string,
  proxyURL?: string | null,
): Promise<CopilotModelsCache> {
  const session = await exchangeSessionToken(oauthToken, proxyURL);
  const resp = await fetch(`${session.apiBaseURL}/models`, {
    headers: {
      authorization: `Bearer ${session.token}`,
      accept: "application/json",
      ...COPILOT_HEADERS,
    },
    ...(proxyURL ? { proxy: proxyURL } : {}),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`copilot /models failed (${resp.status}): ${text.slice(0, 200)}`);
  }
  const payload = (await resp.json()) as { data?: unknown };
  const entries = Array.isArray(payload.data) ? payload.data : [];
  const models: CopilotSubscriptionModel[] = [];
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
      continue;
    }
    if (entry.model_picker_enabled === false) {
      continue;
    }
    const policy = isObject(entry.policy) ? entry.policy : null;
    if (policy?.state === "disabled") {
      continue;
    }
    const endpoints = Array.isArray(entry.supported_endpoints)
      ? entry.supported_endpoints.filter((e): e is string => typeof e === "string")
      : [];
    const usable =
      endpoints.length === 0 ||
      endpoints.includes("/chat/completions") ||
      endpoints.includes("/responses");
    if (!usable) {
      continue;
    }
    const capabilities = isObject(entry.capabilities) ? entry.capabilities : null;
    const limits = capabilities && isObject(capabilities.limits) ? capabilities.limits : null;
    const supports = capabilities && isObject(capabilities.supports) ? capabilities.supports : null;
    models.push({
      id: entry.id,
      name: typeof entry.name === "string" ? entry.name : undefined,
      contextWindow: positiveInt(limits?.max_context_window_tokens),
      maxOutput: positiveInt(limits?.max_output_tokens),
      reasoning: supports
        ? supports.adaptive_thinking === true ||
          (Array.isArray(supports.reasoning_effort) && supports.reasoning_effort.length > 0) ||
          undefined
        : undefined,
      vision: supports?.vision === true || undefined,
      endpoints: endpoints.length > 0 ? endpoints : undefined,
    });
  }
  if (models.length === 0) {
    throw new Error("copilot /models returned no usable chat models");
  }
  return { version: 3, fetchedAt: new Date().toISOString(), apiBaseURL: session.apiBaseURL, models };
}

function copilotModelsCachePath(dataDirAbs: string): string {
  return join(dataDirAbs, "cache", COPILOT_MODELS_CACHE_FILE);
}

export function loadCopilotModelsCacheSync(dataDirAbs: string): CopilotModelsCache | null {
  try {
    const raw = readFileSync(copilotModelsCachePath(dataDirAbs), "utf8");
    const parsed = JSON.parse(raw) as Partial<CopilotModelsCache> | null;
    if (!parsed || !Array.isArray(parsed.models)) {
      return null;
    }
    const models = parsed.models.filter(
      (m): m is CopilotSubscriptionModel =>
        isObject(m) && typeof m.id === "string" && m.id.length > 0,
    );
    if (models.length === 0) {
      return null;
    }
    return {
      version: typeof parsed.version === "number" ? parsed.version : 1,
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : "",
      apiBaseURL:
        typeof parsed.apiBaseURL === "string" && parsed.apiBaseURL.length > 0
          ? parsed.apiBaseURL
          : COPILOT_BASE_URL,
      models,
    };
  } catch {
    return null;
  }
}

export async function saveCopilotModelsCache(
  dataDirAbs: string,
  cache: CopilotModelsCache,
): Promise<void> {
  await mkdir(join(dataDirAbs, "cache"), { recursive: true });
  await writeFile(copilotModelsCachePath(dataDirAbs), `${JSON.stringify(cache, null, 2)}\n`, "utf8");
}

export function isCopilotModelsCacheStale(
  cache: CopilotModelsCache | null,
  ttlHours = 24,
): boolean {
  if (!cache) {
    return true;
  }
  // Caches written before endpoint metadata existed (v1) or before vision
  // metadata (v2) are stale: refresh so routing/vision become available.
  if (cache.version !== 3) {
    return true;
  }
  const fetchedAtMs = Date.parse(cache.fetchedAt);
  if (!Number.isFinite(fetchedAtMs)) {
    return true;
  }
  return Date.now() - fetchedAtMs >= Math.max(1, ttlHours) * 60 * 60 * 1000;
}

export class CopilotModel implements ModelPort {
  private readonly oauthToken: string;
  private readonly model: string;
  private readonly proxyURL: string | null;
  private readonly temperature?: number;
  private readonly endpoints?: string[];
  readonly supportsVision: boolean;
  private session: CopilotSessionToken | null = null;

  constructor(options: {
    oauthToken: string;
    model: string;
    proxyURL?: string | null;
    temperature?: number;
    endpoints?: string[];
    vision?: boolean;
  }) {
    this.oauthToken = options.oauthToken;
    this.model = options.model;
    this.proxyURL = options.proxyURL ?? null;
    this.temperature = options.temperature;
    this.endpoints = options.endpoints;
    this.supportsVision = options.vision === true;
  }

  get modelName(): string {
    return this.model;
  }

  get available(): boolean {
    return this.oauthToken.length > 0;
  }

  private async getSessionToken(): Promise<CopilotSessionToken> {
    if (this.session && this.session.expiresAt > Date.now() + 5 * 60 * 1000) {
      return this.session;
    }
    this.session = await exchangeSessionToken(this.oauthToken, this.proxyURL);
    return this.session;
  }

  /** Responses-only models (GPT-5/6, Grok, MAI flashes) reject /chat/completions. */
  private useResponsesApi(): boolean {
    const endpoints = this.endpoints;
    if (!endpoints || endpoints.length === 0) {
      return false;
    }
    return !endpoints.includes("/chat/completions") && endpoints.includes("/responses");
  }

  private async client(): Promise<ModelPort> {
    const session = await this.getSessionToken();
    if (this.useResponsesApi()) {
      return new OpenAIResponsesModel({
        baseURL: session.apiBaseURL,
        apiKey: session.token,
        model: this.model,
        headers: COPILOT_HEADERS,
        temperature: this.temperature,
        proxyURL: this.proxyURL,
        vision: this.supportsVision,
      });
    }
    return new OpenAICompatModel({
      baseURL: session.apiBaseURL,
      apiKeyEnvName: "GITHUB_COPILOT_OAUTH",
      apiKey: session.token,
      model: this.model,
      headers: COPILOT_HEADERS,
      temperature: this.temperature,
      proxyURL: this.proxyURL,
      vision: this.supportsVision,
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
