import type { AgentConfig } from "../config";
import { AnthropicModel } from "./anthropic";
import { CopilotModel } from "./copilot";
import { OpenAICompatModel } from "./openai-compat";
import type { ModelPort } from "./port";
import { getProviderPreset, type ModelCapabilityConfig, type ProviderType } from "./presets";

export interface ModelSelection {
  provider: string;
  model: string;
  temperature?: number;
  reasoningEffort?: string;
}

export interface CreatedModel {
  model: ModelPort;
  providerName: string;
  modelId: string;
  contextWindow?: number;
  maxOutput?: number;
}

export interface RuntimeProviderConfig {
  type: ProviderType;
  baseURL: string;
  apiKeyEnv: string;
  headers: Record<string, string>;
  models?: Record<string, ModelCapabilityConfig>;
  catalogApiKeyEnvs?: string[];
}

export interface ModelRuntimeContext {
  resolveProvider?: (providerName: string) => RuntimeProviderConfig | null;
  resolveApiKey?: (
    providerName: string,
    provider: RuntimeProviderConfig,
  ) => string | null;
  /** Proxy for providers that need it (e.g. GitHub Copilot in CN networks). */
  proxyURL?: string | null;
}

export function createModel(
  role: "main" | "aux",
  config: AgentConfig,
  override?: ModelSelection,
  runtime?: ModelRuntimeContext,
): CreatedModel {
  const selected = override ?? (role === "aux" ? config.models.aux ?? config.models.main : config.models.main);
  const providerName = selected.provider;
  const provider =
    runtime?.resolveProvider?.(providerName) ??
    config.providers[providerName] ??
    (() => {
      const preset = getProviderPreset(providerName);
      if (!preset) {
        return null;
      }
      return {
        type: preset.type,
        baseURL: preset.baseURL,
        apiKeyEnv: preset.apiKeyEnv,
        headers: preset.headers ?? {},
        models: preset.models ?? {},
      };
    })();
  if (!provider) {
    throw new Error(`Unknown provider "${providerName}" for ${role} model.`);
  }
  const modelMeta = provider.models?.[selected.model];
  const apiKey =
    provider.apiKeyEnv === ""
      ? null
      : (runtime?.resolveApiKey?.(providerName, provider) ??
        process.env[provider.apiKeyEnv] ??
        null);
  if (provider.type === "anthropic") {
    return {
      model: new AnthropicModel({
        baseURL: provider.baseURL,
        apiKeyEnvName: provider.apiKeyEnv,
        apiKey,
        model: selected.model,
        headers: provider.headers,
        temperature: selected.temperature,
        maxOutput: modelMeta?.maxOutput,
      }),
      providerName,
      modelId: selected.model,
      contextWindow: modelMeta?.contextWindow,
      maxOutput: modelMeta?.maxOutput,
    };
  }
  if (provider.type === "copilot") {
    return {
      model: new CopilotModel({
        oauthToken: apiKey ?? "",
        model: selected.model,
        proxyURL: runtime?.proxyURL ?? null,
        temperature: selected.temperature,
      }),
      providerName,
      modelId: selected.model,
      contextWindow: modelMeta?.contextWindow,
      maxOutput: modelMeta?.maxOutput,
    };
  }
  return {
    model: new OpenAICompatModel({
      baseURL: provider.baseURL,
      apiKeyEnvName: provider.apiKeyEnv,
      apiKey,
      model: selected.model,
      headers: provider.headers,
      temperature: selected.temperature,
      reasoningEffort: selected.reasoningEffort,
      maxOutput: modelMeta?.maxOutput,
    }),
    providerName,
    modelId: selected.model,
    contextWindow: modelMeta?.contextWindow,
    maxOutput: modelMeta?.maxOutput,
  };
}
