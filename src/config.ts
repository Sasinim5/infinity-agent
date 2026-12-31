import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { applyPendingDataDirChange, recordFailedDataDirChange } from "./storage/dataDirMigration";
import {
  getProviderPreset,
  type ModelCapabilityConfig,
  type ProviderType,
} from "./model/presets";

export interface ProviderConfig {
  type: ProviderType;
  baseURL: string;
  apiKeyEnv: string;
  headers: Record<string, string>;
  models?: Record<string, ModelCapabilityConfig>;
}

export interface ModelSelectionConfig {
  provider: string;
  model: string;
  temperature?: number;
  reasoningEffort?: string;
}

export interface EmbeddingConfig {
  backend: "auto" | "transformers" | "lexical";
  model: string;
  prefix: string;
}

export interface RouterConfig {
  mode: "off" | "auto";
  stickyMargin: number;
  ambiguityMargin: number;
  newTopicThreshold: number | null;
  llmFallback: boolean;
  topK: number;
}

export interface ContextConfig {
  historyTokenBudget: number;
  globalTail: boolean;
  globalTailExchanges: number;
  loopPruneTriggerTokens?: number;
  loopPruneTargetTokens?: number;
  loopHardLimitTokens?: number;
}

export interface LoopPruneConfig {
  triggerTokens: number;
  targetTokens: number;
  keepRecentToolResults: number;
  hardLimitTokens?: number;
}

export const DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS = 100000;
export const DEFAULT_LOOP_PRUNE_TARGET_TOKENS = 60000;
export const DEFAULT_LOOP_PRUNE_OUTPUT_RESERVE_TOKENS = 8192;

export interface AgentRuntimeConfig {
  maxSteps: number;
  /** Per-tool consecutive-failure streak breaker (per turn): warn at N, block at M. */
  streakWarn: number;
  streakBlock: number;
  /** Program-side continuation after turns that end before all todos close. */
  autoContinue: boolean;
  /** Per-chain runtime cap in minutes. */
  autoContinueMaxMinutes: number;
  /** Runaway hard ceiling for continuation turns in one chain. */
  autoContinueHardMaxTurns: number;
}

export interface WatchdogConfig {
  /** Patrol starts once a model request/tool call has run this long. */
  patrolStartSeconds: number;
  /** Model request suspicion threshold. */
  modelSuspectSeconds: number;
  /** Tool call suspicion threshold. */
  toolSuspectSeconds: number;
  /** Hard max minutes for a single model request. */
  modelHardMaxMinutes: number;
  /** Chain idle threshold for lost-trigger recovery. */
  chainIdleSeconds: number;
  /** Idle chain park threshold in minutes (0 disables parking). */
  chainAbandonMinutes: number;
  /** Approval reminder threshold in minutes. */
  approvalReminderMinutes: number;
  /** Task liveness multiplier over task timeout. */
  taskLivenessMultiplier: number;
}

export interface MemoryCompactionConfig {
  enabled: boolean;
  contextBudgetTokens: number;
  triggerRatio: number;
  keepRecentExchanges: number;
}

export interface MemoryConfig {
  injectTokenBudget: number;
  /** Share conversation chunks across workspaces (cwds). Default false: injected
      memory stays within the current workspace; user-scope facts remain global. */
  crossWorkspace: boolean;
  /** Relative relevance floor for injection: items scoring below
      topScore × ratio are dropped. 0 disables (keep everything). Default 0.2. */
  injectMinScoreRatio: number;
  /** Behavioral confirmation: a proposed decision auto-confirms once this many
      further user messages arrive in the same topic without it being superseded
      (continued reliance = implicit endorsement; phrase-based confirmation still
      works). 0 disables. Default 0: continued reliance only proves
      "not contradicted", never "user endorsed" (review REVIEW_2026-12-07 §2C
      TR1) — confirmation must come from the user's explicit signal or the
      conflict-resolution step, not from message count. */
  autoConfirmAfterUserTurns: number;
  compaction: MemoryCompactionConfig;
}

export interface KbConfig {
  injectTokenBudget: number;
  /** High-confidence interest signals auto-start domain build tasks (§20 v2). */
  autoBuild: boolean;
  /** Relative relevance floor for KB injection (same semantics as memory's). */
  injectMinScoreRatio: number;
}

export interface TaskModelEntry {
  provider: string;
  model: string;
  /** Optional user label ("fast/cheap, use for bulk edits"); auto-derived from
      model metadata when empty. Shown to the main agent at dispatch time. */
  hint?: string;
}

export interface TasksConfig {
  maxConcurrent: number;
  allowWrite: boolean;
  /** Auto-start a main-agent verification turn when a task finishes (Web). */
  autoVerify: boolean;
  /** Sub-agent model list. Empty = tasks follow the main model (unless
      modelsAuto). The main agent picks one per task via spawn_task's `model`
      arg; no pick = first entry. */
  models: TaskModelEntry[];
  /** When the list is empty, auto-derive fast-model candidates from connected
      providers instead of following the main model. Default false. */
  modelsAuto: boolean;
  /** Deprecated alias for watchdog.modelSuspectSeconds (task model-request
      suspect threshold). Kept for backward compatibility. */
  livenessTimeoutSeconds: number;
  /** Optional hard wall-clock cap for alive-but-too-long tasks.
      0 = off (default). */
  batchTimeoutMinutes: number;
}

export interface SearchConfig {
  backend: "duckduckgo" | "searxng" | "brave" | "tavily" | "off";
  fallbackBackend: "context7" | "off";
  searxngURL: string;
  autoApprove: boolean;
  preRetrieval: boolean;
  injectTokenBudget: number;
  timeoutMs: number;
  onToolError: boolean;
  proxyURL: string | null;
  proxyAutoDetect: boolean;
}

export interface ToolsConfig {
  maxOutputChars: number;
  allowOutsideCwd: boolean;
  autoApprove: string[];
  /** Approve every tool without prompting (Settings → General). Default false:
      write/shell/MCP tools require manual approval; read-only tools stay
      auto-approved. Turn on for prompt-free operation. */
  autoApproveAll: boolean;
  /** Extra directories readable (read/list/glob/grep only) outside cwd. */
  readOnlyPaths: string[];
}

export interface WebConfig {
  allowPrivateUrls: boolean;
  port: number;
  /** Opt-in convenience for development: persist the auth token in browser
      localStorage so page refreshes/hot-reloads skip the token gate. Default
      false = memory-only (M6 secure default). */
  rememberToken: boolean;
}

export interface RulesConfig {
  enabled: boolean;
  maxTokens: number;
}

export interface CatalogConfig {
  enabled: boolean;
  ttlHours: number;
}

export interface McpServerEntry {
  name: string;
  /** stdio transport: command + args (e.g. ["npx", "-y", "some-mcp-server"]). */
  command?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** streamable HTTP transport endpoint. */
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  /** Workspace path prefixes where this server's tools take priority. The
      special value "auto" binds to the project path the server itself reports
      (see enforceProbe) — the enforcement follows whatever project the
      attached editor has open, no hardcoded paths. */
  enforceFor?: string[];
  /** Restrict enforcement to these file extensions (e.g. [".tscn", ".gd"]).
      Absent = every file write in the enforced workspace is gated. */
  enforceExtensions?: string[];
  /** How to ask the server for its attached project path when enforceFor
      contains "auto". Defaults to godot-ai's session_manage. */
  enforceProbe?: { tool: string; args?: Record<string, unknown>; field?: string };
}

export interface McpConfig {
  servers: McpServerEntry[];
}

export interface PersonaConfig {
  enabled: boolean;
  tone: string;
  detail: string;
  format: string;
  styleAdjust: Record<string, string>;
}

export interface LanguageConfig {
  thinking: "auto" | "en";
  reply: "follow_user";
}

export interface AgentConfig {
  providers: Record<string, ProviderConfig>;
  models: {
    main: ModelSelectionConfig;
    /** When absent, aux follows the main model (createModel falls back). */
    aux?: ModelSelectionConfig;
    /** Optional supervisor model for auto-continue judgment. */
    supervisor?: ModelSelectionConfig;
  };
  embedding: EmbeddingConfig;
  router: RouterConfig;
  context: ContextConfig;
  agent: AgentRuntimeConfig;
  watchdog: WatchdogConfig;
  memory: MemoryConfig;
  kb: KbConfig;
  tasks: TasksConfig;
  search: SearchConfig;
  tools: ToolsConfig;
  web: WebConfig;
  rules: RulesConfig;
  catalog: CatalogConfig;
  mcp: McpConfig;
  persona: PersonaConfig;
  language: LanguageConfig;
  showReasoning: boolean;
  dataDir: string;
}

const defaults: AgentConfig = {
  providers: {
    "kimi-code-cn": {
      type: "openai-compatible",
      baseURL: "https://api.kimi.com/coding/v1",
      apiKeyEnv: "KIMI_API_KEY",
      headers: {},
    },
  },
  models: {
    main: {
      provider: "kimi-code-cn",
      model: "kimi-for-coding",
    },
    aux: {
      provider: "kimi-code-cn",
      model: "kimi-for-coding",
    },
    supervisor: undefined,
  },
  embedding: {
    backend: "lexical",
    model: "Xenova/multilingual-e5-small",
    prefix: "query: ",
  },
  router: {
    mode: "off",
    stickyMargin: 0.05,
    ambiguityMargin: 0.03,
    newTopicThreshold: null,
    llmFallback: true,
    topK: 3,
  },
  context: {
    historyTokenBudget: 24000,
    globalTail: false,
    globalTailExchanges: 2,
    loopPruneTriggerTokens: DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
    loopPruneTargetTokens: DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
  },
  agent: {
    maxSteps: 200,
    streakWarn: 3,
    streakBlock: 5,
    autoContinue: true,
    autoContinueMaxMinutes: 360,
    autoContinueHardMaxTurns: 100,
  },
  watchdog: {
    patrolStartSeconds: 300,
    modelSuspectSeconds: 180,
    toolSuspectSeconds: 300,
    modelHardMaxMinutes: 30,
    chainIdleSeconds: 120,
    chainAbandonMinutes: 30,
    approvalReminderMinutes: 10,
    taskLivenessMultiplier: 2,
  },
  memory: {
    injectTokenBudget: 4000,
    crossWorkspace: false,
    injectMinScoreRatio: 0.2,
    autoConfirmAfterUserTurns: 0,
    compaction: {
      enabled: true,
      contextBudgetTokens: 24000,
      triggerRatio: 0.65,
      keepRecentExchanges: 6,
    },
  },
  kb: {
    injectTokenBudget: 2500,
    autoBuild: true,
    injectMinScoreRatio: 0.2,
  },
  tasks: {
    maxConcurrent: 1,
    allowWrite: true,
    autoVerify: true,
    models: [],
    modelsAuto: false,
    livenessTimeoutSeconds: 300,
    batchTimeoutMinutes: 0,
  },
  search: {
    backend: "duckduckgo",
    fallbackBackend: "context7",
    searxngURL: "http://localhost:8080",
    autoApprove: true,
    preRetrieval: true,
    injectTokenBudget: 2500,
    timeoutMs: 8000,
    onToolError: true,
    proxyURL: null,
    proxyAutoDetect: true,
  },
  tools: {
    maxOutputChars: 12000,
    allowOutsideCwd: false,
    // Approve-all is governed by autoApproveAll (Settings → General); the list
    // stays for explicit per-tool exceptions ("*" remains a legacy escape hatch).
    autoApprove: [],
    autoApproveAll: false,
    readOnlyPaths: [],
  },
  web: {
    allowPrivateUrls: false,
    rememberToken: false,
    port: 8788,
  },
  rules: {
    enabled: true,
    maxTokens: 4000,
  },
  catalog: {
    enabled: true,
    ttlHours: 24,
  },
  mcp: {
    servers: [],
  },
  persona: {
    enabled: false,
    tone: "",
    detail: "",
    format: "",
    styleAdjust: {},
  },
  language: {
    thinking: "auto",
    reply: "follow_user",
  },
  showReasoning: false,
  dataDir: "./data",
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function expandEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (raw, name: string) => process.env[name] ?? raw);
}

function normalizeHeaders(value: unknown): Record<string, string> {
  if (!isObject(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => typeof v === "string") as Array<
      [string, string]
    >,
  );
}

function mergeProviders(partial: Record<string, unknown>): Record<string, ProviderConfig> {
  const providersInput = isObject(partial.providers) ? partial.providers : {};
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, rawProvider] of Object.entries(providersInput)) {
    if (!isObject(rawProvider)) {
      continue;
    }
    const type =
      rawProvider.type === "openai-compatible" || rawProvider.type === "anthropic"
        ? rawProvider.type
        : "openai-compatible";
    const modelsInput = isObject(rawProvider.models) ? rawProvider.models : {};
    const models: Record<string, ModelCapabilityConfig> = {};
    for (const [modelId, rawModel] of Object.entries(modelsInput)) {
      if (!isObject(rawModel)) {
        continue;
      }
      models[modelId] = {
        contextWindow:
          typeof rawModel.contextWindow === "number" && rawModel.contextWindow > 0
            ? Math.floor(rawModel.contextWindow)
            : undefined,
        maxOutput:
          typeof rawModel.maxOutput === "number" && rawModel.maxOutput > 0
            ? Math.floor(rawModel.maxOutput)
            : undefined,
        reasoning:
          typeof rawModel.reasoning === "boolean" ? rawModel.reasoning : undefined,
        vision: typeof rawModel.vision === "boolean" ? rawModel.vision : undefined,
        endpoints: Array.isArray(rawModel.endpoints)
          ? rawModel.endpoints.filter((e): e is string => typeof e === "string")
          : undefined,
      };
    }
    providers[name] = {
      type,
      baseURL:
        typeof rawProvider.baseURL === "string"
          ? rawProvider.baseURL
          : defaults.providers["kimi-code-cn"].baseURL,
      apiKeyEnv:
        typeof rawProvider.apiKeyEnv === "string"
          ? rawProvider.apiKeyEnv
          : defaults.providers["kimi-code-cn"].apiKeyEnv,
      headers: normalizeHeaders(rawProvider.headers),
      models,
    };
  }
  return providers;
}

function mapLegacyProvider(partial: Record<string, unknown>): {
  providers: Record<string, ProviderConfig>;
  modelsMain: ModelSelectionConfig;
} | null {
  if (!isObject(partial.provider)) {
    return null;
  }
  const legacy = partial.provider;
  const model =
    typeof legacy.model === "string" ? legacy.model : defaults.models.main.model;
  const provider: ProviderConfig = {
    type: "openai-compatible",
    baseURL:
      typeof legacy.baseURL === "string"
        ? legacy.baseURL
        : defaults.providers["kimi-code-cn"].baseURL,
    apiKeyEnv:
      typeof legacy.apiKeyEnv === "string"
        ? legacy.apiKeyEnv
        : defaults.providers["kimi-code-cn"].apiKeyEnv,
    headers: normalizeHeaders(legacy.headers),
    models: {
      [model]: {},
    },
  };
  return {
    providers: { default: provider },
    modelsMain: {
      provider: "default",
      model,
      temperature: typeof legacy.temperature === "number" ? legacy.temperature : undefined,
    },
  };
}

function resolveProviderConfig(
  name: string,
  providers: Record<string, ProviderConfig>,
): ProviderConfig | null {
  if (providers[name]) {
    return providers[name];
  }
  const preset = getProviderPreset(name);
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
}

function normalizeModelSelection(
  raw: unknown,
  fallback: ModelSelectionConfig,
): ModelSelectionConfig {
  const base = isObject(raw) ? raw : {};
  return {
    provider:
      typeof base.provider === "string" ? base.provider : fallback.provider,
    model: typeof base.model === "string" ? base.model : fallback.model,
    temperature:
      typeof base.temperature === "number" ? base.temperature : fallback.temperature,
    reasoningEffort:
      typeof base.reasoningEffort === "string"
        ? base.reasoningEffort
        : fallback.reasoningEffort,
  };
}

export function mergeConfig(partial: unknown): AgentConfig {
  if (!isObject(partial)) {
    return structuredClone(defaults);
  }

  const legacy = mapLegacyProvider(partial);
  const providerMap =
    Object.keys(mergeProviders(partial)).length > 0
      ? mergeProviders(partial)
      : legacy?.providers ?? structuredClone(defaults.providers);
  const modelsInput = isObject(partial.models) ? partial.models : {};
  const mainSelection = normalizeModelSelection(
    modelsInput.main,
    legacy?.modelsMain ?? defaults.models.main,
  );
  // Absent aux must stay ABSENT: materializing it here made the "aux follows
  // the main model" branch in createModel dead code (the object was always
  // truthy, so aux got a default/legacy model instead of the real main).
  const auxSelection = modelsInput.aux
    ? normalizeModelSelection(modelsInput.aux, mainSelection)
    : undefined;
  const supervisorSelection = modelsInput.supervisor
    ? normalizeModelSelection(modelsInput.supervisor, mainSelection)
    : undefined;

  for (const selection of [mainSelection, auxSelection, supervisorSelection].filter((s): s is ModelSelectionConfig => !!s)) {
    const provider = resolveProviderConfig(selection.provider, providerMap);
    if (!provider) {
      // The models.dev catalog is loaded only AFTER config parsing, in
      // createAppContext(). An aux provider supplied exclusively by that catalog
      // is therefore valid even though it is absent from providers + presets here.
      // Preserve it for the later providerState lookup instead of silently
      // replacing the user's saved choice with the built-in default on reboot.
      if (selection !== auxSelection) {
        selection.provider = defaults.models.main.provider;
        selection.model = defaults.models.main.model;
      }
      continue;
    }
    providerMap[selection.provider] = provider;
  }

  const embeddingInput = isObject(partial.embedding) ? partial.embedding : {};
  const routerInput = isObject(partial.router) ? partial.router : {};
  const contextInput = isObject(partial.context) ? partial.context : {};
  const agentInput = isObject(partial.agent) ? partial.agent : {};
  const memoryInput = isObject(partial.memory) ? partial.memory : {};
  const memoryCompactionInput = isObject(memoryInput.compaction)
    ? memoryInput.compaction
    : {};
  const searchInput = isObject(partial.search) ? partial.search : {};
  const kbInput = isObject(partial.kb) ? partial.kb : {};
  const tasksInput = isObject(partial.tasks) ? partial.tasks : {};
  const toolsInput = isObject(partial.tools) ? partial.tools : {};
  const webInput = isObject(partial.web) ? partial.web : {};
  const rulesInput = isObject(partial.rules) ? partial.rules : {};
  const personaInput = isObject(partial.persona) ? partial.persona : {};
  const languageInput = isObject(partial.language) ? partial.language : {};
  const catalogInput = isObject(partial.catalog) ? partial.catalog : {};
  const mcpInput = isObject(partial.mcp) ? partial.mcp : {};
  const watchdogInput = isObject(partial.watchdog) ? partial.watchdog : {};
  const taskLivenessAlias =
    typeof tasksInput.livenessTimeoutSeconds === "number" &&
    tasksInput.livenessTimeoutSeconds > 0
      ? Math.floor(tasksInput.livenessTimeoutSeconds)
      : null;

  const config: AgentConfig = {
    providers: providerMap,
    models: {
      main: mainSelection,
      aux: auxSelection,
      supervisor: supervisorSelection,
    },
    embedding: {
      backend:
        embeddingInput.backend === "auto" ||
        embeddingInput.backend === "transformers" ||
        embeddingInput.backend === "lexical"
          ? embeddingInput.backend
          : defaults.embedding.backend,
      model:
        typeof embeddingInput.model === "string"
          ? embeddingInput.model
          : defaults.embedding.model,
      prefix:
        typeof embeddingInput.prefix === "string"
          ? embeddingInput.prefix
          : defaults.embedding.prefix,
    },
    router: {
      mode:
        routerInput.mode === "off" || routerInput.mode === "auto"
          ? routerInput.mode
          : defaults.router.mode,
      stickyMargin:
        typeof routerInput.stickyMargin === "number"
          ? routerInput.stickyMargin
          : defaults.router.stickyMargin,
      ambiguityMargin:
        typeof routerInput.ambiguityMargin === "number"
          ? routerInput.ambiguityMargin
          : defaults.router.ambiguityMargin,
      newTopicThreshold:
        typeof routerInput.newTopicThreshold === "number"
          ? routerInput.newTopicThreshold
          : defaults.router.newTopicThreshold,
      llmFallback:
        typeof routerInput.llmFallback === "boolean"
          ? routerInput.llmFallback
          : defaults.router.llmFallback,
      topK:
        typeof routerInput.topK === "number" && routerInput.topK > 0
          ? Math.floor(routerInput.topK)
          : defaults.router.topK,
    },
    context: {
      historyTokenBudget:
        typeof contextInput.historyTokenBudget === "number"
          ? contextInput.historyTokenBudget
          : defaults.context.historyTokenBudget,
      globalTail:
        typeof contextInput.globalTail === "boolean"
          ? contextInput.globalTail
          : defaults.context.globalTail,
      globalTailExchanges:
        typeof contextInput.globalTailExchanges === "number" &&
        contextInput.globalTailExchanges > 0
          ? Math.floor(contextInput.globalTailExchanges)
          : defaults.context.globalTailExchanges,
      loopPruneTriggerTokens:
        typeof contextInput.loopPruneTriggerTokens === "number" &&
        contextInput.loopPruneTriggerTokens > 0
          ? Math.floor(contextInput.loopPruneTriggerTokens)
          : DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
      loopPruneTargetTokens:
        typeof contextInput.loopPruneTargetTokens === "number" &&
        contextInput.loopPruneTargetTokens > 0
          ? Math.floor(contextInput.loopPruneTargetTokens)
          : DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
      loopHardLimitTokens:
        typeof contextInput.loopHardLimitTokens === "number" &&
        contextInput.loopHardLimitTokens > 0
          ? Math.floor(contextInput.loopHardLimitTokens)
          : undefined,
    },
    agent: {
      maxSteps:
        typeof agentInput.maxSteps === "number" && agentInput.maxSteps > 0
          ? Math.floor(agentInput.maxSteps)
          : defaults.agent.maxSteps,
      streakWarn:
        typeof agentInput.streakWarn === "number" && agentInput.streakWarn >= 2
          ? Math.floor(agentInput.streakWarn)
          : defaults.agent.streakWarn,
      streakBlock:
        typeof agentInput.streakBlock === "number" &&
        agentInput.streakBlock > Math.max(2, typeof agentInput.streakWarn === "number" ? agentInput.streakWarn : defaults.agent.streakWarn)
          ? Math.floor(agentInput.streakBlock)
          : defaults.agent.streakBlock,
      autoContinue:
        typeof agentInput.autoContinue === "boolean"
          ? agentInput.autoContinue
          : defaults.agent.autoContinue,
      autoContinueMaxMinutes:
        typeof agentInput.autoContinueMaxMinutes === "number" &&
        agentInput.autoContinueMaxMinutes >= 0
          ? Math.floor(agentInput.autoContinueMaxMinutes)
          : defaults.agent.autoContinueMaxMinutes,
      autoContinueHardMaxTurns:
        typeof agentInput.autoContinueHardMaxTurns === "number" &&
        agentInput.autoContinueHardMaxTurns > 0
          ? Math.floor(agentInput.autoContinueHardMaxTurns)
          : defaults.agent.autoContinueHardMaxTurns,
    },
    watchdog: {
      patrolStartSeconds:
        typeof watchdogInput.patrolStartSeconds === "number" &&
        watchdogInput.patrolStartSeconds > 0
          ? Math.floor(watchdogInput.patrolStartSeconds)
          : defaults.watchdog.patrolStartSeconds,
      modelSuspectSeconds:
        typeof watchdogInput.modelSuspectSeconds === "number" &&
        watchdogInput.modelSuspectSeconds > 0
          ? Math.floor(watchdogInput.modelSuspectSeconds)
          : taskLivenessAlias ?? defaults.watchdog.modelSuspectSeconds,
      toolSuspectSeconds:
        typeof watchdogInput.toolSuspectSeconds === "number" &&
        watchdogInput.toolSuspectSeconds > 0
          ? Math.floor(watchdogInput.toolSuspectSeconds)
          : defaults.watchdog.toolSuspectSeconds,
      modelHardMaxMinutes:
        typeof watchdogInput.modelHardMaxMinutes === "number" &&
        watchdogInput.modelHardMaxMinutes > 0
          ? Math.floor(watchdogInput.modelHardMaxMinutes)
          : defaults.watchdog.modelHardMaxMinutes,
      chainIdleSeconds:
        typeof watchdogInput.chainIdleSeconds === "number" &&
        watchdogInput.chainIdleSeconds > 0
          ? Math.floor(watchdogInput.chainIdleSeconds)
          : defaults.watchdog.chainIdleSeconds,
      chainAbandonMinutes:
        typeof watchdogInput.chainAbandonMinutes === "number" &&
        watchdogInput.chainAbandonMinutes >= 0
          ? Math.floor(watchdogInput.chainAbandonMinutes)
          : defaults.watchdog.chainAbandonMinutes,
      approvalReminderMinutes:
        typeof watchdogInput.approvalReminderMinutes === "number" &&
        watchdogInput.approvalReminderMinutes > 0
          ? Math.floor(watchdogInput.approvalReminderMinutes)
          : defaults.watchdog.approvalReminderMinutes,
      taskLivenessMultiplier:
        typeof watchdogInput.taskLivenessMultiplier === "number" &&
        watchdogInput.taskLivenessMultiplier > 0
          ? Math.floor(watchdogInput.taskLivenessMultiplier)
          : defaults.watchdog.taskLivenessMultiplier,
    },
    memory: {
      injectTokenBudget:
        typeof memoryInput.injectTokenBudget === "number" &&
        memoryInput.injectTokenBudget > 0
          ? Math.floor(memoryInput.injectTokenBudget)
          : defaults.memory.injectTokenBudget,
      crossWorkspace:
        typeof memoryInput.crossWorkspace === "boolean"
          ? memoryInput.crossWorkspace
          : defaults.memory.crossWorkspace,
      injectMinScoreRatio:
        typeof memoryInput.injectMinScoreRatio === "number" &&
        memoryInput.injectMinScoreRatio >= 0 &&
        memoryInput.injectMinScoreRatio < 1
          ? memoryInput.injectMinScoreRatio
          : defaults.memory.injectMinScoreRatio,
      autoConfirmAfterUserTurns:
        typeof memoryInput.autoConfirmAfterUserTurns === "number" &&
        memoryInput.autoConfirmAfterUserTurns >= 0
          ? Math.floor(memoryInput.autoConfirmAfterUserTurns)
          : defaults.memory.autoConfirmAfterUserTurns,
      compaction: {
        enabled:
          typeof memoryCompactionInput.enabled === "boolean"
            ? memoryCompactionInput.enabled
            : defaults.memory.compaction.enabled,
        contextBudgetTokens:
          typeof memoryCompactionInput.contextBudgetTokens === "number" &&
          memoryCompactionInput.contextBudgetTokens > 0
            ? Math.floor(memoryCompactionInput.contextBudgetTokens)
            : defaults.memory.compaction.contextBudgetTokens,
        triggerRatio:
          typeof memoryCompactionInput.triggerRatio === "number" &&
          memoryCompactionInput.triggerRatio > 0 &&
          memoryCompactionInput.triggerRatio <= 1
            ? memoryCompactionInput.triggerRatio
            : defaults.memory.compaction.triggerRatio,
        keepRecentExchanges:
          typeof memoryCompactionInput.keepRecentExchanges === "number" &&
          memoryCompactionInput.keepRecentExchanges > 0
            ? Math.floor(memoryCompactionInput.keepRecentExchanges)
            : defaults.memory.compaction.keepRecentExchanges,
      },
    },
    kb: {
      injectTokenBudget:
        typeof kbInput.injectTokenBudget === "number" && kbInput.injectTokenBudget > 0
          ? Math.floor(kbInput.injectTokenBudget)
          : defaults.kb.injectTokenBudget,
      autoBuild:
        typeof kbInput.autoBuild === "boolean"
          ? kbInput.autoBuild
          : defaults.kb.autoBuild,
      injectMinScoreRatio:
        typeof kbInput.injectMinScoreRatio === "number" &&
        kbInput.injectMinScoreRatio >= 0 &&
        kbInput.injectMinScoreRatio < 1
          ? kbInput.injectMinScoreRatio
          : defaults.kb.injectMinScoreRatio,
    },
    tasks: {
      maxConcurrent:
        typeof tasksInput.maxConcurrent === "number" && tasksInput.maxConcurrent > 0
          ? Math.floor(tasksInput.maxConcurrent)
          : defaults.tasks.maxConcurrent,
      allowWrite:
        typeof tasksInput.allowWrite === "boolean"
          ? tasksInput.allowWrite
          : defaults.tasks.allowWrite,
      autoVerify:
        typeof tasksInput.autoVerify === "boolean"
          ? tasksInput.autoVerify
          : defaults.tasks.autoVerify,
      models: (Array.isArray(tasksInput.models) ? tasksInput.models : [])
        .filter(isObject)
        .map((raw) => ({
          provider: typeof raw.provider === "string" ? raw.provider : "",
          model: typeof raw.model === "string" ? raw.model : "",
          hint: typeof raw.hint === "string" && raw.hint.trim() ? raw.hint.trim() : undefined,
        }))
        .filter((entry) => entry.provider.length > 0 && entry.model.length > 0),
      modelsAuto:
        typeof tasksInput.modelsAuto === "boolean"
          ? tasksInput.modelsAuto
          : defaults.tasks.modelsAuto,
      batchTimeoutMinutes:
        typeof tasksInput.batchTimeoutMinutes === "number" &&
        tasksInput.batchTimeoutMinutes >= 0
          ? Math.floor(tasksInput.batchTimeoutMinutes)
          : defaults.tasks.batchTimeoutMinutes,
      livenessTimeoutSeconds:
        typeof tasksInput.livenessTimeoutSeconds === "number" &&
        tasksInput.livenessTimeoutSeconds >= 0
          ? Math.floor(tasksInput.livenessTimeoutSeconds)
          : defaults.tasks.livenessTimeoutSeconds,
    },
    search: {
      backend:
        searchInput.backend === "duckduckgo" ||
        searchInput.backend === "searxng" ||
        searchInput.backend === "brave" ||
        searchInput.backend === "tavily" ||
        searchInput.backend === "off"
          ? searchInput.backend
          : defaults.search.backend,
      fallbackBackend:
        searchInput.fallbackBackend === "context7" || searchInput.fallbackBackend === "off"
          ? searchInput.fallbackBackend
          : defaults.search.fallbackBackend,
      searxngURL:
        typeof searchInput.searxngURL === "string"
          ? searchInput.searxngURL
          : defaults.search.searxngURL,
      autoApprove:
        typeof searchInput.autoApprove === "boolean"
          ? searchInput.autoApprove
          : defaults.search.autoApprove,
      preRetrieval:
        typeof searchInput.preRetrieval === "boolean"
          ? searchInput.preRetrieval
          : defaults.search.preRetrieval,
      injectTokenBudget:
        typeof searchInput.injectTokenBudget === "number" &&
        searchInput.injectTokenBudget > 0
          ? Math.floor(searchInput.injectTokenBudget)
          : defaults.search.injectTokenBudget,
      timeoutMs:
        typeof searchInput.timeoutMs === "number" && searchInput.timeoutMs > 0
          ? Math.floor(searchInput.timeoutMs)
          : defaults.search.timeoutMs,
      onToolError:
        typeof searchInput.onToolError === "boolean"
          ? searchInput.onToolError
          : defaults.search.onToolError,
      proxyURL:
        typeof searchInput.proxyURL === "string" && searchInput.proxyURL.trim()
          ? searchInput.proxyURL.trim()
          : defaults.search.proxyURL,
      proxyAutoDetect:
        typeof searchInput.proxyAutoDetect === "boolean"
          ? searchInput.proxyAutoDetect
          : defaults.search.proxyAutoDetect,
    },
    tools: {
      maxOutputChars:
        typeof toolsInput.maxOutputChars === "number" && toolsInput.maxOutputChars > 0
          ? Math.floor(toolsInput.maxOutputChars)
          : defaults.tools.maxOutputChars,
      allowOutsideCwd:
        typeof toolsInput.allowOutsideCwd === "boolean"
          ? toolsInput.allowOutsideCwd
          : defaults.tools.allowOutsideCwd,
      autoApprove: Array.isArray(toolsInput.autoApprove)
        ? toolsInput.autoApprove.filter((v): v is string => typeof v === "string")
        : defaults.tools.autoApprove,
      autoApproveAll:
        typeof toolsInput.autoApproveAll === "boolean"
          ? toolsInput.autoApproveAll
          : defaults.tools.autoApproveAll,
      readOnlyPaths: Array.isArray(toolsInput.readOnlyPaths)
        ? toolsInput.readOnlyPaths
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => expandEnvVars(v.trim()))
        : defaults.tools.readOnlyPaths,
    },
    web: {
      allowPrivateUrls:
        typeof webInput.allowPrivateUrls === "boolean"
          ? webInput.allowPrivateUrls
          : defaults.web.allowPrivateUrls,
      port:
        typeof webInput.port === "number" && Number.isInteger(webInput.port) && webInput.port > 0
          ? webInput.port
          : defaults.web.port,
      rememberToken:
        typeof webInput.rememberToken === "boolean"
          ? webInput.rememberToken
          : defaults.web.rememberToken,
    },
    rules: {
      enabled:
        typeof rulesInput.enabled === "boolean"
          ? rulesInput.enabled
          : defaults.rules.enabled,
      maxTokens:
        typeof rulesInput.maxTokens === "number" && rulesInput.maxTokens > 0
          ? Math.floor(rulesInput.maxTokens)
          : defaults.rules.maxTokens,
    },
    catalog: {
      enabled:
        typeof catalogInput.enabled === "boolean"
          ? catalogInput.enabled
          : defaults.catalog.enabled,
      ttlHours:
        typeof catalogInput.ttlHours === "number" && catalogInput.ttlHours > 0
          ? Math.floor(catalogInput.ttlHours)
          : defaults.catalog.ttlHours,
    },
    mcp: {
      servers: (Array.isArray(mcpInput.servers) ? mcpInput.servers : [])
        .filter(isObject)
        .map((raw) => ({
          name: typeof raw.name === "string" ? raw.name : "",
          command: Array.isArray(raw.command)
            ? raw.command.filter((c): c is string => typeof c === "string" && c.length > 0)
            : undefined,
          env: isObject(raw.env)
            ? Object.fromEntries(
                Object.entries(raw.env).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              )
            : undefined,
          cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
          url: typeof raw.url === "string" ? raw.url : undefined,
          headers: isObject(raw.headers)
            ? Object.fromEntries(
                Object.entries(raw.headers).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              )
            : undefined,
          enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
          enforceFor: Array.isArray(raw.enforceFor)
            ? raw.enforceFor.filter((p): p is string => typeof p === "string" && p.length > 0)
            : undefined,
          enforceExtensions: Array.isArray(raw.enforceExtensions)
            ? raw.enforceExtensions
                .filter((e): e is string => typeof e === "string" && e.length > 0)
                .map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`))
            : undefined,
          enforceProbe:
            isObject(raw.enforceProbe) && typeof raw.enforceProbe.tool === "string"
              ? {
                  tool: raw.enforceProbe.tool,
                  args: isObject(raw.enforceProbe.args) ? raw.enforceProbe.args : undefined,
                  field:
                    typeof raw.enforceProbe.field === "string"
                      ? raw.enforceProbe.field
                      : undefined,
                }
              : undefined,
        }))
        .filter((entry) => entry.name.length > 0 && ((entry.command?.length ?? 0) > 0 || !!entry.url)),
    },
    persona: {
      enabled:
        typeof personaInput.enabled === "boolean"
          ? personaInput.enabled
          : defaults.persona.enabled,
      tone: typeof personaInput.tone === "string" ? personaInput.tone : defaults.persona.tone,
      detail:
        typeof personaInput.detail === "string"
          ? personaInput.detail
          : defaults.persona.detail,
      format:
        typeof personaInput.format === "string"
          ? personaInput.format
          : defaults.persona.format,
      styleAdjust: isObject(personaInput.styleAdjust)
        ? Object.fromEntries(
            Object.entries(personaInput.styleAdjust).filter(
              ([, v]) => typeof v === "string",
            ) as Array<[string, string]>,
          )
        : defaults.persona.styleAdjust,
    },
    language: {
      thinking: languageInput.thinking === "en" ? "en" : defaults.language.thinking,
      reply: "follow_user",
    },
    showReasoning:
      typeof partial.showReasoning === "boolean"
        ? partial.showReasoning
        : defaults.showReasoning,
    dataDir:
      typeof partial.dataDir === "string" ? partial.dataDir : defaults.dataDir,
  };

  const mainProvider = config.providers[config.models.main.provider];
  const mainModelMeta = mainProvider?.models?.[config.models.main.model];
  if (typeof mainModelMeta?.contextWindow === "number" && mainModelMeta.contextWindow > 0) {
    const cap = Math.floor(mainModelMeta.contextWindow * 0.7);
    config.memory.compaction.contextBudgetTokens = Math.min(
      config.memory.compaction.contextBudgetTokens,
      cap,
    );
  }
  if (
    (config.context.loopPruneTargetTokens ?? DEFAULT_LOOP_PRUNE_TARGET_TOKENS) >=
      (config.context.loopPruneTriggerTokens ?? DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS)
  ) {
    config.context.loopPruneTriggerTokens = DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS;
    config.context.loopPruneTargetTokens = DEFAULT_LOOP_PRUNE_TARGET_TOKENS;
  }

  return config;
}

export function resolveLoopPruneConfig(input: {
  contextWindowTokens?: number | null;
  fallbackTriggerTokens: number;
  fallbackTargetTokens: number;
  fallbackHardLimitTokens?: number;
  keepRecentToolResults?: number;
}): LoopPruneConfig {
  const keepRecentToolResults = Math.max(0, Math.floor(input.keepRecentToolResults ?? 6));
  let hardLimitTokens: number | undefined;
  if (typeof input.contextWindowTokens === "number" && input.contextWindowTokens > 0) {
    const windowTokens = Math.floor(input.contextWindowTokens);
    const triggerTokens = Math.max(
      1,
      Math.min(
        Math.floor(windowTokens * 0.6),
        Math.floor(input.fallbackTriggerTokens),
      ),
    );
    const targetTokens = Math.max(
      1,
      Math.min(
        Math.floor(windowTokens * 0.4),
        Math.floor(input.fallbackTargetTokens),
      ),
    );
    const outputReserve = Math.min(
      DEFAULT_LOOP_PRUNE_OUTPUT_RESERVE_TOKENS,
      Math.floor(windowTokens * 0.25),
    );
    hardLimitTokens = Math.max(1, Math.floor(windowTokens * 0.9) - outputReserve);
    if (targetTokens < triggerTokens) {
      return {
        triggerTokens,
        targetTokens,
        keepRecentToolResults,
        hardLimitTokens,
      };
    }
  } else if (
    typeof input.fallbackHardLimitTokens === "number" &&
    input.fallbackHardLimitTokens > 0
  ) {
    hardLimitTokens = Math.floor(input.fallbackHardLimitTokens);
  }
  return {
    triggerTokens: input.fallbackTriggerTokens,
    targetTokens: input.fallbackTargetTokens,
    keepRecentToolResults,
    ...(hardLimitTokens !== undefined ? { hardLimitTokens } : {}),
  };
}

export interface LoadedConfig {
  config: AgentConfig;
  configPath: string;
  dataDirAbs: string;
}

export async function loadConfig(cwd: string): Promise<LoadedConfig> {
  const iaHomeRaw = process.env.IA_HOME?.trim() ?? "";
  const baseDir = iaHomeRaw ? resolve(iaHomeRaw) : cwd;
  if (iaHomeRaw) {
    await mkdir(baseDir, { recursive: true });
  }
  const configPath = resolve(baseDir, "config.json");
  try {
    await applyPendingDataDirChange(configPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await recordFailedDataDirChange(configPath, message);
    process.stderr.write(`[data-dir migration] failed: ${message}\n`);
  }
  let parsed: unknown = {};
  try {
    const raw = await readFile(configPath, "utf8");
    parsed = JSON.parse(raw);
  } catch {
    parsed = {};
  }
  const config = mergeConfig(parsed);
  const dataDirAbs = isAbsolute(config.dataDir)
    ? config.dataDir
    : resolve(baseDir, config.dataDir);
  await mkdir(dataDirAbs, { recursive: true });

  return { config, configPath, dataDirAbs };
}
