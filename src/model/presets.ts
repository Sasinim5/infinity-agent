export type ProviderType = "openai-compatible" | "anthropic" | "copilot";

export interface ModelCapabilityConfig {
  name?: string;
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
}

export interface ProviderDefinition {
  type: ProviderType;
  baseURL: string;
  apiKeyEnv: string;
  headers?: Record<string, string>;
  models?: Record<string, ModelCapabilityConfig>;
}

// NOTE: Verify provider URLs and terms with your own account before use.
export const PROVIDER_PRESETS: Record<string, ProviderDefinition> = {
  "kimi-code-cn": {
    type: "openai-compatible",
    baseURL: "https://api.kimi.com/coding/v1",
    apiKeyEnv: "KIMI_API_KEY",
  },
  "kimi-code-global": {
    type: "openai-compatible",
    baseURL: "https://api.kimi.ai/coding/v1",
    apiKeyEnv: "KIMI_API_KEY",
  },
  "moonshot-cn": {
    type: "openai-compatible",
    baseURL: "https://api.moonshot.cn/v1",
    apiKeyEnv: "MOONSHOT_API_KEY",
  },
  moonshot: {
    type: "openai-compatible",
    baseURL: "https://api.moonshot.ai/v1",
    apiKeyEnv: "MOONSHOT_API_KEY",
  },
  openai: {
    type: "openai-compatible",
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  deepseek: {
    type: "openai-compatible",
    baseURL: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
  },
  openrouter: {
    type: "openai-compatible",
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
  },
  "zai-coding": {
    type: "openai-compatible",
    baseURL: "https://api.z.ai/api/coding/paas/v4",
    apiKeyEnv: "ZAI_API_KEY",
  },
  ollama: {
    type: "openai-compatible",
    baseURL: "http://localhost:11434/v1",
    apiKeyEnv: "",
  },
  anthropic: {
    type: "anthropic",
    baseURL: "https://api.anthropic.com/v1",
    apiKeyEnv: "ANTHROPIC_API_KEY",
  },
  "github-copilot": {
    type: "copilot",
    baseURL: "https://api.githubcopilot.com",
    apiKeyEnv: "",
  },
};

export const PROVIDER_PRESET_NAMES = Object.keys(PROVIDER_PRESETS);

// NOTE: Model IDs can change over time; verify them against provider docs before use.
export const PRESET_MODEL_SUGGESTIONS: Record<string, string[]> = {
  "kimi-code-cn": [
    "kimi-for-coding",
    "kimi-for-coding-highspeed",
    "k3",
    "k3.1-pro",
  ],
  "kimi-code-global": [
    "kimi-for-coding",
    "kimi-for-coding-highspeed",
    "k3",
    "k3.1-pro",
  ],
  "moonshot-cn": ["kimi-k3", "kimi-k2.6"],
  moonshot: ["kimi-k3", "kimi-k2.6"],
  openai: ["gpt-4.1", "gpt-4o-mini"],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  anthropic: ["claude-sonnet-4-5", "claude-haiku-4-5"],
  "github-copilot": ["gpt-4o", "gpt-4.1", "claude-3.7-sonnet", "claude-sonnet-4", "o3-mini"],
  openrouter: [],
  "zai-coding": ["glm-4.6"],
  ollama: [],
};

export function getProviderPreset(name: string): ProviderDefinition | null {
  return PROVIDER_PRESETS[name] ? structuredClone(PROVIDER_PRESETS[name]) : null;
}

export function getPresetModelSuggestions(name: string): string[] {
  return [...(PRESET_MODEL_SUGGESTIONS[name] ?? [])];
}
