import { readFile, writeFile } from "node:fs/promises";
import {
  DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
  DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
  loadConfig,
  type AgentConfig,
} from "../config";
import type { ModelOption } from "../cli/commands";
import type { ContextCompositionEntry } from "../context/builder";
import { createSimilarityBackend } from "../embed/index";
import { JsonlLogger } from "../log/jsonl";
import type {
  ModelSelection,
  ModelRuntimeContext,
  RuntimeProviderConfig,
} from "../model/factory";
import { createModel } from "../model/factory";
import {
  getProviderPreset,
  PROVIDER_PRESET_NAMES,
  getPresetModelSuggestions,
} from "../model/presets";
import {
  isCatalogStale,
  loadCatalogCacheSync,
  refreshCatalogCache,
  type CatalogSnapshot,
} from "../model/catalog";
import {
  fetchCopilotModels,
  isCopilotModelsCacheStale,
  loadCopilotModelsCacheSync,
  saveCopilotModelsCache,
  type CopilotModelsCache,
} from "../model/copilot";
import { Router } from "../router/router";
import { openStore, type SessionRow, type TopicRow } from "../store/db";
import { detectSystemProxy } from "../util/sysproxy";
import { redactUnknown } from "../util/redact";
import {
  loadRuntimeState,
  saveRuntimeState,
  type RuntimeState as PersistedRuntimeState,
} from "../util/runtimeState";
import { TopicService } from "../topics/topics";
import { MemoryService, type LastInjectionDebug } from "../memory/service";
import { createVectorStore } from "../memory/vectors";
import type { KbService } from "../kb/service";
import type { ModelPort } from "../model/port";
import { TaskService } from "../tasks/service";
import { CredentialStore, maskApiKey } from "../auth/credentials";
import { McpManager } from "../mcp/manager";
import { SessionRuntime, createKbServiceForCwd } from "./session";

export interface RuntimeState {
  currentTopic: TopicRow | null;
  pendingForcedNewTitle: string | null;
  lastContextComposition: ContextCompositionEntry[];
  lastMemoryDebug: LastInjectionDebug | null;
  coreMemoryPrefix: string;
  coreMemoryTopicId: string | null;
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

export function normalizeForcedTitle(raw: string | null): string | undefined {
  if (raw === null) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function truncateForStorage(text: string, maxChars = 20000): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} chars]`;
}

export interface ResolvedProviderState extends RuntimeProviderConfig {
  id: string;
  configured: boolean;
  local: boolean;
  configuredModelIds: string[];
  catalogModelIds: string[];
  /** Live per-subscription model list (GitHub Copilot); replaces preset/catalog when non-empty. */
  subscriptionModelIds: string[];
}

function mergeModelMetadata(
  primary: Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean; vision?: boolean; endpoints?: string[] }>,
  fallback: Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean; vision?: boolean; endpoints?: string[] }>,
): Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean; vision?: boolean; endpoints?: string[] }> {
  const out: Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean; vision?: boolean; endpoints?: string[] }> = {};
  const ids = new Set([...Object.keys(fallback), ...Object.keys(primary)]);
  for (const id of ids) {
    const p = primary[id] ?? {};
    const f = fallback[id] ?? {};
    out[id] = {
      name: p.name ?? f.name,
      contextWindow: p.contextWindow ?? f.contextWindow,
      maxOutput: p.maxOutput ?? f.maxOutput,
      reasoning: p.reasoning ?? f.reasoning,
      vision: p.vision ?? f.vision,
      endpoints: p.endpoints ?? f.endpoints,
    };
  }
  return out;
}

function buildProviderState(
  config: AgentConfig,
  catalog: CatalogSnapshot | null,
  copilotCache: CopilotModelsCache | null,
): Record<string, ResolvedProviderState> {
  const providerIds = new Set<string>([
    ...Object.keys(config.providers),
    ...Object.keys(catalog?.providers ?? {}),
    ...PROVIDER_PRESET_NAMES,
  ]);
  const providers: Record<string, ResolvedProviderState> = {};
  for (const id of providerIds) {
    const configured = config.providers[id];
    const catalogProvider = catalog?.providers[id];
    const preset = getProviderPreset(id);
    let base =
      configured ??
      (catalogProvider
        ? {
            type: catalogProvider.type,
            baseURL: catalogProvider.baseURL,
            apiKeyEnv: catalogProvider.env[0] ?? "",
            headers: {},
            models: catalogProvider.models,
          }
        : preset);
    if (!base) {
      continue;
    }
    // GitHub Copilot: the preset type (session-token exchange) must win over the
    // generic catalog entry, and the live API base comes from the token exchange.
    if (id === "github-copilot" && !configured) {
      base = {
        ...base,
        type: preset?.type ?? base.type,
        baseURL: copilotCache?.apiBaseURL || base.baseURL,
      };
    }
    const catalogModels = catalogProvider?.models ?? {};
    let mergedModels = mergeModelMetadata(base.models ?? {}, catalogModels);
    const subscriptionModelIds =
      id === "github-copilot" && copilotCache ? copilotCache.models.map((m) => m.id) : [];
    if (copilotCache && subscriptionModelIds.length > 0 && id === "github-copilot") {
      const subscriptionMeta: Record<
        string,
        { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean; vision?: boolean; endpoints?: string[] }
      > = {};
      for (const m of copilotCache.models) {
        subscriptionMeta[m.id] = {
          name: m.name,
          contextWindow: m.contextWindow,
          maxOutput: m.maxOutput,
          reasoning: m.reasoning,
          vision: m.vision,
          endpoints: m.endpoints,
        };
      }
      mergedModels = mergeModelMetadata(subscriptionMeta, mergedModels);
    }
    const modelIds = new Set<string>([
      ...Object.keys(mergedModels),
      ...getPresetModelSuggestions(id),
      ...subscriptionModelIds,
    ]);
    for (const modelId of modelIds) {
      if (!mergedModels[modelId]) {
        mergedModels[modelId] = {};
      }
    }
    const catalogApiKeyEnvs = (catalogProvider?.env ?? []).filter(
      (envName) => envName !== base.apiKeyEnv,
    );
    providers[id] = {
      id,
      type: base.type,
      baseURL: base.baseURL,
      apiKeyEnv: base.apiKeyEnv,
      headers: base.headers ?? {},
      models: mergedModels,
      catalogApiKeyEnvs,
      configured: Boolean(configured),
      local: id === "ollama",
      configuredModelIds: Object.keys(configured?.models ?? {}),
      catalogModelIds: Object.keys(catalogProvider?.models ?? {}),
      subscriptionModelIds,
    };
  }
  return providers;
}

function listModelOptionsImpl(
  providers: Record<string, ResolvedProviderState>,
  credentials: CredentialStore,
  currentMainModel: string,
  filter?: string,
): { options: ModelOption[]; hiddenCount: number } {
  const normalizedFilter = filter?.toLowerCase();
  const options: ModelOption[] = [];
  for (const provider of Object.values(providers)) {
    const hasUsableKey =
      provider.local ||
      credentials.resolveApiKey(provider.id, provider.apiKeyEnv, provider.catalogApiKeyEnvs ?? [])
        .apiKey !== null;
    if (!normalizedFilter && !hasUsableKey) {
      continue;
    }
    const includeCatalogModels = provider.configured || hasUsableKey || provider.local;
    const modelIds = new Set<string>(provider.configuredModelIds);
    if (provider.subscriptionModelIds.length > 0) {
      // Live per-subscription list replaces the static preset/catalog sources.
      for (const modelId of provider.subscriptionModelIds) {
        modelIds.add(modelId);
      }
    } else {
      for (const modelId of getPresetModelSuggestions(provider.id)) {
        modelIds.add(modelId);
      }
      if (includeCatalogModels) {
        for (const modelId of provider.catalogModelIds) {
          modelIds.add(modelId);
        }
      }
    }
    const keyStatus: "ok" | "missing" | "none" = provider.local
      ? "none"
      : hasUsableKey
        ? "ok"
        : "missing";
    for (const modelId of modelIds) {
      const meta = provider.models?.[modelId];
      options.push({
        provider: provider.id,
        model: modelId,
        displayName: meta?.name,
        current: `${provider.id}/${modelId}` === currentMainModel,
        keyStatus,
        local: provider.local,
        contextWindow: meta?.contextWindow,
      });
    }
  }
  const filtered = options
    .filter((entry) => {
      if (!normalizedFilter) {
        return true;
      }
      return (
        entry.provider.toLowerCase().includes(normalizedFilter) ||
        entry.model.toLowerCase().includes(normalizedFilter)
      );
    })
    .sort(
      (a, b) =>
        a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    );
  const maxItems = 60;
  return {
    options: filtered.slice(0, maxItems),
    hiddenCount: Math.max(0, filtered.length - maxItems),
  };
}

type Store = Awaited<ReturnType<typeof openStore>>;
type SimilarityBackend = Awaited<ReturnType<typeof createSimilarityBackend>>;
type MainModel = ReturnType<typeof createModel>["model"];

export interface AppContext {
  readonly startupCwd: string;
  readonly configPath: string;
  readonly config: AgentConfig;
  readonly dataDirAbs: string;
  readonly searchProxySource: "config" | "system" | null;
  readonly logger: JsonlLogger;
  readonly credentials: CredentialStore;
  readonly store: Store;
  readonly modelRuntime: ModelRuntimeContext;
  readonly mainSelection: ModelSelection;
  readonly auxModel: MainModel;
  readonly auxModelName: string;
  getSupervisorModel(): { model: MainModel; name: string };
  readonly similarity: SimilarityBackend;
  readonly vectorStore: ReturnType<typeof createVectorStore>;
  readonly memoryService: MemoryService;
  readonly topicService: TopicService;
  readonly router: Router;
  readonly taskService: TaskService;
  readonly mcpManager: McpManager;
  readonly initialSession: SessionRow;
  /** Per-session runtimes, keyed by session id. */
  readonly runtimes: Map<string, SessionRuntime>;
  /** Global main model label ("provider/model"); main model is shared across sessions. */
  currentMainModel: string;
  emitConfigChanged: (keys: string[]) => void;
  emitMcpChanged: () => void;
  /** Interactive prompt; host (CLI/Web) must install an implementation. */
  prompt: (text: string) => Promise<string>;
  getCatalogSnapshot(): CatalogSnapshot | null;
  getProviderState(): Record<string, ResolvedProviderState>;
  /** Sub-agent model list with effective labels (user hint or auto-derived). */
  getSubagentModels(): Array<{ spec: string; label: string; source: "config" | "auto" }>;
  getModel(): MainModel;
  getOrCreateRuntime(session: SessionRow): Promise<SessionRuntime>;
  /** TaskService callback: resolve the KbService owning a session (runtime registry, ad-hoc fallback). */
  resolveKbService(sessionId: string): KbService;
  providerIdsSorted(): string[];
  providerKeyStatus(providerId: string): {
    status: "env" | "saved" | "none" | "local";
    envName: string | null;
    savedMasked: string | null;
  };
  rebuildMainModel(): string | null;
  refreshCatalog(forced: boolean): Promise<string>;
  refreshCopilotModels(trigger?: "login" | "startup" | "manual"): Promise<string>;
  listModelOptions(filter?: string): { options: ModelOption[]; hiddenCount: number };
  loginProvider(providerId: string): Promise<string>;
  logoutProvider(providerId: string): Promise<string>;
  listKeys(): string;
  switchMainModel(specifier: string): string;
  getPersistedUiState(): {
    currentSessionId: string | null;
    viewTopicBySession: Record<string, string>;
  };
  savePersistedUiState(input: {
    currentSessionId?: string | null;
    viewTopic?: { sessionId: string; topicId: string } | null;
  }): Promise<void>;
  agentConfigGet(section: "mcp" | "search" | "router" | "keys"): Record<string, unknown>;
  agentConfigSetMcpServers(servers: unknown[]): Promise<Record<string, unknown>>;
  agentConfigSetSearch(input: {
    proxyURL?: string | null;
    proxyAutoDetect?: boolean;
  }): Promise<Record<string, unknown>>;
  agentConfigSetRouter(mode: "off" | "auto"): Promise<Record<string, unknown>>;
  agentConfigAddKey(input: {
    providerId: string;
    key: string;
    label?: string;
  }): Promise<Record<string, unknown>>;
  shutdown(): Promise<void>;
}

export async function createAppContext(startupCwd: string): Promise<AppContext> {
  const { config, configPath, dataDirAbs } = await loadConfig(startupCwd);
  let searchProxySource: "config" | "system" | null = config.search.proxyURL
    ? "config"
    : null;
  if (!config.search.proxyURL && config.search.proxyAutoDetect) {
    const detected = detectSystemProxy();
    if (detected) {
      config.search.proxyURL = detected;
      searchProxySource = "system";
    }
  }
  const logger = new JsonlLogger(dataDirAbs);
  const credentials = await CredentialStore.load();
  let catalogSnapshot: CatalogSnapshot | null =
    config.catalog.enabled ? loadCatalogCacheSync(dataDirAbs) : null;
  let copilotModelsCache = loadCopilotModelsCacheSync(dataDirAbs);
  let providerState = buildProviderState(config, catalogSnapshot, copilotModelsCache);

  const modelRuntime: ModelRuntimeContext = {
    resolveProvider: (providerName) => providerState[providerName] ?? null,
    resolveApiKey: (providerName, provider) =>
      credentials.resolveApiKey(
        providerName,
        provider.apiKeyEnv,
        provider.catalogApiKeyEnvs ?? [],
      ).apiKey,
    proxyURL: config.search.proxyURL,
    persistApiKey: (providerName, oldMaterial, newMaterial) => {
      void credentials.updateKeyByMaterial(providerName, oldMaterial, newMaterial);
    },
  };

  const mainProviderMeta = providerState[config.models.main.provider]?.models?.[config.models.main.model];
  if (
    typeof mainProviderMeta?.contextWindow === "number" &&
    mainProviderMeta.contextWindow > 0
  ) {
    const cap = Math.floor(mainProviderMeta.contextWindow * 0.7);
    config.memory.compaction.contextBudgetTokens = Math.min(
      config.memory.compaction.contextBudgetTokens,
      cap,
    );
  }

  const store = await openStore(dataDirAbs);
  let runtimeState: PersistedRuntimeState = await loadRuntimeState(dataDirAbs);
  const persistRuntimeState = (patch: Partial<PersistedRuntimeState>): void => {
    runtimeState = { ...runtimeState, ...patch };
    void saveRuntimeState(dataDirAbs, runtimeState);
  };
  const mainSelection: ModelSelection = { ...config.models.main };
  if (runtimeState.mainModel) {
    const [savedProvider, savedModel] = runtimeState.mainModel.split("/");
    if (savedProvider && savedModel) {
      mainSelection.provider = savedProvider;
      mainSelection.model = savedModel;
    }
  }
  let initialMainModelInfo: ReturnType<typeof createModel>;
  try {
    initialMainModelInfo = createModel("main", config, mainSelection, modelRuntime);
  } catch {
    // Saved selection unavailable (provider/key removed) -> fall back to config default.
    mainSelection.provider = config.models.main.provider;
    mainSelection.model = config.models.main.model;
    initialMainModelInfo = createModel("main", config, mainSelection, modelRuntime);
  }
  // aux defaults to following the EFFECTIVE main selection (including the
  // runtime-state restore), not the raw config main - otherwise switching the
  // main model leaves aux (card updates, compaction, routing LLM) behind on a
  // possibly-dead provider.
  let auxModelInfo: ReturnType<typeof createModel>;
  if (config.models.aux) {
    try {
      // Catalog-only providers become resolvable here, after buildProviderState
      // has merged the models.dev cache. mergeConfig deliberately preserves them.
      auxModelInfo = createModel("aux", config, undefined, modelRuntime);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const selection = `${config.models.aux.provider}/${config.models.aux.model}`;
      process.stdout.write(`[warn] aux model ${selection} unavailable: ${message}; using main model\n`);
      void logger.log("warning", {
        source: "model-config",
        message: `Aux model ${selection} unavailable; using main model`,
        error: message,
      });
      auxModelInfo = createModel("aux", config, { ...mainSelection }, modelRuntime);
    }
  } else {
    auxModelInfo = createModel("aux", config, { ...mainSelection }, modelRuntime);
  }
  let model = initialMainModelInfo.model;
  const auxModel = auxModelInfo.model;
  const similarity = await createSimilarityBackend({
    backend: config.embedding.backend,
    model: config.embedding.model,
    prefix: config.embedding.prefix,
    logger: (m) => {
      process.stdout.write(`${m}\n`);
    },
  });
  const initialSession = store.getOrCreateSession(startupCwd, { touchExisting: false });
  const vectorStore = createVectorStore(
    store.db,
    "embedding" in similarity ? similarity.embedding : null,
  );
  const memoryService = new MemoryService(store, config.memory, vectorStore);
  const topicService = new TopicService({
    store,
    similarity,
    model: auxModel,
    fallbackModel: initialMainModelInfo.model,
    memoryConfig: config.memory,
    showWarnings: (m) => {
      process.stdout.write(`${m}\n`);
      void logger.log("warning", { source: "topic-card", message: m });
    },
  });
  const router = new Router({
    store,
    backend: similarity,
    config: config.router,
    model: auxModel,
  });

  const runtimes = new Map<string, SessionRuntime>();
  const resolveKbService = (sessionId: string): KbService => {
    const runtime = runtimes.get(sessionId);
    if (runtime) {
      return runtime.kbService;
    }
    const session = store.getSession(sessionId);
    return createKbServiceForCwd({
      store,
      config,
      cwd: session?.cwd ?? startupCwd,
    });
  };

  const mcpManager = new McpManager(config.mcp.servers, config.search.proxyURL);

  /** Auto-derived label for a sub-agent model entry when the user set no hint. */
  const deriveModelHint = (
    modelId: string,
    meta?: { reasoning?: boolean; contextWindow?: number },
  ): string => {
    const parts: string[] = [];
    if (/(flash|haiku|highspeed|lite|air|nano|mini(?!max))/i.test(modelId)) {
      parts.push("fast/cheap");
    }
    if (meta?.reasoning) {
      parts.push("reasoning");
    }
    if ((meta?.contextWindow ?? 0) >= 500000) {
      parts.push("long-context");
    }
    return parts.length > 0 ? parts.join(", ") : "general";
  };

  /** One-shot model research: specs already queued this session. */
  const modelResearchEnqueued = new Set<string>();
  const maybeEnqueueModelResearch = (spec: string): void => {
    if (modelResearchEnqueued.has(spec)) {
      return;
    }
    if (store.getModelNote(spec)) {
      return;
    }
    modelResearchEnqueued.add(spec);
    const slash = spec.indexOf("/");
    const provider = spec.slice(0, slash);
    const model = spec.slice(slash + 1);
    taskService.createStandaloneTask(
      initialSession.id,
      [
        `Research the LLM "${model}" (provider: ${provider}) and record a capability note for sub-agent model selection.`,
        "",
        `SYSTEM CONTRACT: the model_notes store ends up with a concise capability note for spec "${spec}", written via the model_note_save tool.`,
        "",
        "NOTE: the model_note_save tool IS available in your toolset — call it directly. Do not spend steps verifying its existence (no grep/list_dir probes); if a call fails, read the error and retry with corrected arguments.",
        "",
        "EXECUTION PLAN:",
        '1. web_search for this model\'s coding capability, benchmark ranking and tier (exact model id plus "coding benchmark" / "ranking").',
        "2. Cross-check 1-2 reliable sources (official docs, LMArena, benchmark sites). If the model cannot be identified, do not guess wildly.",
        `3. Call model_note_save with spec="${spec}" and a one-line English note (<=160 chars): "tier: flagship|balanced|fast-cheap; coding: strong|decent|weak; best for: ...; avoid for: ...". If the model is unknown, save "tier: unknown; coding: unknown; best for: general tasks; avoid for: critical work".`,
        "",
        "ACCEPTANCE CRITERIA:",
        `- model_note_save was called with spec "${spec}" and a non-empty note.`,
        "- The note states a coding tier.",
        "",
        "NON-GOALS: no file changes, no config changes.",
      ].join("\n"),
    );
  };

  /** Label precedence: user hint > researched model note > metadata heuristic
      (which also triggers the one-shot research task). */
  const labelForEntry = (
    spec: string,
    modelId: string,
    hint: string | undefined,
    meta?: { reasoning?: boolean; contextWindow?: number },
  ): string => {
    if (hint) {
      return hint;
    }
    const note = store.getModelNote(spec);
    if (note) {
      return note.note;
    }
    maybeEnqueueModelResearch(spec);
    return deriveModelHint(modelId, meta);
  };

  const getSubagentModels = (): Array<{ spec: string; label: string; source: "config" | "auto" }> => {
    if (config.tasks.models.length > 0) {
      return config.tasks.models.map((entry) => {
        const spec = `${entry.provider}/${entry.model}`;
        const meta = providerState[entry.provider]?.models?.[entry.model];
        return {
          spec,
          label: labelForEntry(spec, entry.model, entry.hint, meta),
          source: "config" as const,
        };
      });
    }
    // Auto mode (modelsAuto=true, no config entries): derive a fast-model
    // candidate per keyed provider so sub-agents get a sensible cheap default
    // without any user setup. The main model's provider sorts first; providers
    // with no fast-pattern model are skipped (never auto-pick expensive models).
    if (!config.tasks.modelsAuto) {
      return [];
    }
    const fastPattern = /(flash|haiku|highspeed|lite|air|nano|mini(?!max))/i;
    const providerIds = Object.keys(providerState).sort((a, b) => {
      if (a === mainSelection.provider) return -1;
      if (b === mainSelection.provider) return 1;
      return a.localeCompare(b);
    });
    const out: Array<{ spec: string; label: string; source: "auto" }> = [];
    for (const id of providerIds) {
      if (out.length >= 4) break;
      const provider = providerState[id];
      if (!provider || (!provider.local && !credentials.resolveApiKey(id, provider.apiKeyEnv, provider.catalogApiKeyEnvs ?? []).apiKey)) {
        continue;
      }
      const modelId = Object.keys(provider.models ?? {}).find((m) => fastPattern.test(m));
      if (!modelId) continue;
      const meta = provider.models?.[modelId];
      const spec = `${id}/${modelId}`;
      out.push({
        spec,
        label: `${labelForEntry(spec, modelId, undefined, meta)}${store.getModelNote(spec) ? "" : " (auto)"}`,
        source: "auto",
      });
    }
    return out;
  };

  const fleetUsable = (entryProvider: string): boolean => {
    const provider = providerState[entryProvider];
    if (!provider) {
      return false;
    }
    if (provider.local) {
      return true;
    }
    return (
      credentials.resolveApiKey(
        provider.id,
        provider.apiKeyEnv,
        provider.catalogApiKeyEnvs ?? [],
      ).apiKey !== null
    );
  };

  const resolveTaskModel = (
    spec: string | null,
  ): { model: ModelPort; name: string; fallbackFrom: string | null } => {
    // Effective candidates: explicit config when present, else auto-derived.
    const effective = getSubagentModels();
    const usable = fleetUsable;
    const pick = (spec: string) => {
      const slash = spec.indexOf("/");
      const created = createModel(
        "aux",
        config,
        { provider: spec.slice(0, slash), model: spec.slice(slash + 1) },
        modelRuntime,
      );
      return {
        model: created.model as ModelPort,
        name: `${created.providerName}/${created.modelId}`,
      };
    };
    if (spec) {
      const entry = effective.find((e) => e.spec === spec);
      if (entry && usable(entry.spec.slice(0, entry.spec.indexOf("/")))) {
        try {
          return { ...pick(entry.spec), fallbackFrom: null };
        } catch {
          // requested entry failed to build → main model fallback
        }
      }
      return {
        model,
        name: `${mainSelection.provider}/${mainSelection.model}`,
        fallbackFrom: spec,
      };
    }
    // No explicit pick: the caller decides who judges. spawn_task enforces an
    // explicit model at the schema level, so reaching this means a human
    // dispatched /task without a model — use their current main model (the
    // human's own choice), never a program-guessed "cheapest" regex.
    return {
      model,
      name: `${mainSelection.provider}/${mainSelection.model}`,
      fallbackFrom: null,
    };
  };

  /** Static cheap-tier pick for PROGRAM-created tasks (KB builds, model
      research) where no model or human is in the loop to judge — a documented
      necessary evil, not a dispatch mechanism. */
  const cheapestFleetSpec = (): string | null => {
    const pool = getSubagentModels();
    if (pool.length === 0) return null;
    const cheapSignal = /(fast|cheap|flash|haiku|highspeed|lite|air|nano|balanced|mini(?!max))/i;
    const flagshipSignal = /(flagship|premium)/i;
    const usablePool = pool.filter((e) => fleetUsable(e.spec.slice(0, e.spec.indexOf("/"))));
    const entry =
      usablePool.find((e) => cheapSignal.test(e.label) && !flagshipSignal.test(e.label)) ??
      usablePool.find((e) => !flagshipSignal.test(e.label)) ??
      usablePool[0] ??
      null;
    return entry ? entry.spec : null;
  };

  const taskService = new TaskService({
    store,
    model,
    config: config.tasks,
    memoryService,
    resolveKbService,
    agentMaxSteps: () => config.agent.maxSteps,
    streakWarn: config.agent.streakWarn,
    streakBlock: config.agent.streakBlock,
    showReasoning: config.showReasoning,
    maxOutputChars: config.tools.maxOutputChars,
    searchConfig: config.search,
    readOnlyPaths: config.tools.readOnlyPaths,
    mcpManager,
    resolveTaskModel,
    resolveModelContextWindow: (spec) => {
      const slash = spec.indexOf("/");
      if (slash <= 0 || slash >= spec.length - 1) {
        return null;
      }
      const providerId = spec.slice(0, slash);
      const modelId = spec.slice(slash + 1);
      const window = providerState[providerId]?.models?.[modelId]?.contextWindow;
      return typeof window === "number" && window > 0 ? Math.floor(window) : null;
    },
    loopPruneFallback: {
      triggerTokens:
        config.context.loopPruneTriggerTokens ?? DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
      targetTokens:
        config.context.loopPruneTargetTokens ?? DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
      hardLimitTokens: config.context.loopHardLimitTokens,
    },
    programTaskSpec: cheapestFleetSpec,
    refineTaskTitle: (topicId, taskPrompt, result) =>
      topicService.refineTaskTitle(topicId, taskPrompt, result),
    onTaskDoneNotice: (_sessionId, line) => {
      process.stdout.write(`\n${line}\n`);
    },
    onTaskLog: (event, data) => {
      void logger.log(event, data);
    },
    auxModel,
  });
  taskService.start();

  // Assigned before return; closures below only run after createAppContext resolves.
  let ctx!: AppContext;
  const ensureObject = (raw: Record<string, unknown>, key: string): Record<string, unknown> => {
    const value = raw[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    const created: Record<string, unknown> = {};
    raw[key] = created;
    return created;
  };
  const patchConfigFile = async (mutate: (raw: Record<string, unknown>) => void): Promise<void> => {
    let raw: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(await readFile(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      raw = {};
    }
    mutate(raw);
    await writeFile(configPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  };

  const providerIdsSorted = (): string[] => {
    return Object.keys(providerState).sort((a, b) => a.localeCompare(b));
  };

  const providerKeyStatus = (
    providerId: string,
  ): {
    status: "env" | "saved" | "none" | "local";
    envName: string | null;
    savedMasked: string | null;
  } => {
    const provider = providerState[providerId];
    if (!provider) {
      return { status: "none", envName: null, savedMasked: null };
    }
    if (provider.local) {
      return { status: "local", envName: null, savedMasked: null };
    }
    const resolved = credentials.resolveApiKey(
      providerId,
      provider.apiKeyEnv,
      provider.catalogApiKeyEnvs ?? [],
    );
    const saved = credentials.getSaved(providerId);
    if (resolved.source === "env") {
      return {
        status: "env",
        envName: resolved.envName ?? null,
        savedMasked: saved ? maskApiKey(saved) : null,
      };
    }
    if (resolved.source === "saved" && resolved.apiKey) {
      return {
        status: "saved",
        envName: null,
        savedMasked: maskApiKey(resolved.apiKey),
      };
    }
    return { status: "none", envName: null, savedMasked: null };
  };

  const rebuildMainModel = (): string | null => {
    try {
      const next = createModel("main", config, mainSelection, modelRuntime);
      model = next.model;
      taskService.setModel(model);
      ctx.currentMainModel = `${next.providerName}/${next.modelId}`;
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  const refreshCatalog = async (forced: boolean): Promise<string> => {
    if (!config.catalog.enabled && !forced) {
      return "Catalog is disabled in config.";
    }
    try {
      const result = await refreshCatalogCache(dataDirAbs);
      catalogSnapshot = result.snapshot;
      providerState = buildProviderState(config, catalogSnapshot, copilotModelsCache);
      const rebuildError = rebuildMainModel();
      if (rebuildError) {
        return `Catalog refreshed (${result.stats.providers} providers, ${result.stats.models} models). Current model unchanged: ${rebuildError}`;
      }
      return `Catalog refreshed (${result.stats.providers} providers, ${result.stats.models} models).`;
    } catch (error) {
      await logger.log("warning", {
        subsystem: "catalog",
        action: forced ? "manual_refresh" : "background_refresh",
        message: "Failed to refresh models.dev catalog; keeping existing cache.",
        error: error instanceof Error ? error.message : String(error),
      });
      return "Catalog refresh failed; keeping existing catalog cache.";
    }
  };

  if (config.catalog.enabled && isCatalogStale(catalogSnapshot, config.catalog.ttlHours)) {
    void refreshCatalog(false);
  }

  const refreshCopilotModels = async (
    trigger: "login" | "startup" | "manual" = "manual",
  ): Promise<string> => {
    const provider = providerState["github-copilot"];
    const oauthToken = credentials.resolveApiKey(
      "github-copilot",
      provider?.apiKeyEnv ?? "",
      provider?.catalogApiKeyEnvs ?? [],
    ).apiKey;
    if (!oauthToken) {
      return "GitHub Copilot is not connected.";
    }
    try {
      const cache = await fetchCopilotModels(oauthToken, config.search.proxyURL);
      await saveCopilotModelsCache(dataDirAbs, cache);
      copilotModelsCache = cache;
      providerState = buildProviderState(config, catalogSnapshot, copilotModelsCache);
      const rebuildError = rebuildMainModel();
      if (rebuildError) {
        return `Copilot models refreshed (${cache.models.length}). Current model unchanged: ${rebuildError}`;
      }
      return `Copilot models refreshed (${cache.models.length}).`;
    } catch (error) {
      await logger.log("warning", {
        subsystem: "copilot",
        action: `${trigger}_refresh`,
        message: "Failed to refresh Copilot model list; keeping existing list.",
        error: error instanceof Error ? error.message : String(error),
      });
      return "Copilot model refresh failed; keeping existing list.";
    }
  };

  if (isCopilotModelsCacheStale(copilotModelsCache) && credentials.getSaved("github-copilot")) {
    void refreshCopilotModels("startup");
  }

  // Connect configured MCP servers in the background; per-server failures only
  // flip that server's status to "error" (visible in the topbar MCP pill).
  if (mcpManager.serverCount > 0) {
    void mcpManager.start();
  }

  ctx = {
    startupCwd,
    configPath,
    config,
    dataDirAbs,
    searchProxySource,
    logger,
    credentials,
    store,
    modelRuntime,
    mainSelection,
    auxModel,
    auxModelName: `${auxModelInfo.providerName}/${auxModelInfo.modelId}`,
    getSupervisorModel: () => {
      if (config.models.supervisor) {
        const info = createModel("aux", config, { ...config.models.supervisor }, modelRuntime);
        return { model: info.model, name: `${info.providerName}/${info.modelId}` };
      }
      if (config.models.aux) {
        return { model: auxModel, name: ctx.auxModelName };
      }
      return { model, name: ctx.currentMainModel };
    },
    similarity,
    vectorStore,
    memoryService,
    topicService,
    router,
    taskService,
    mcpManager,
    initialSession,
    runtimes,
    currentMainModel: `${initialMainModelInfo.providerName}/${initialMainModelInfo.modelId}`,
    emitConfigChanged: () => {},
    emitMcpChanged: () => {},
    prompt: async () => {
      throw new Error("AppContext.prompt not initialized by host");
    },
    getCatalogSnapshot: () => catalogSnapshot,
    getProviderState: () => providerState,
    getSubagentModels,
    getModel: () => model,
    getOrCreateRuntime: async (session) => {
      const existing = runtimes.get(session.id);
      if (existing) {
        return existing;
      }
      const runtime = await SessionRuntime.create(ctx, session);
      runtimes.set(session.id, runtime);
      return runtime;
    },
    resolveKbService,
    providerIdsSorted,
    providerKeyStatus,
    rebuildMainModel,
    refreshCatalog,
    refreshCopilotModels,
    listModelOptions: (filter) =>
      listModelOptionsImpl(providerState, credentials, ctx.currentMainModel, filter),
    loginProvider: async (providerId) => {
      const provider = providerState[providerId];
      if (!provider) {
        return `Unknown provider "${providerId}".`;
      }
      if (provider.local) {
        return `${providerId} does not require an API key.`;
      }
      const apiKey = (await ctx.prompt("API key: ")).trim();
      if (!apiKey) {
        return "Cancelled (empty key).";
      }
      try {
        await credentials.save(providerId, apiKey);
        const rebuildError =
          mainSelection.provider === providerId ? rebuildMainModel() : null;
        if (rebuildError) {
          return `Saved key for ${providerId}, but failed to rebuild current model: ${rebuildError}`;
        }
        return `Saved key for ${providerId} (${maskApiKey(apiKey)}).`;
      } catch (error) {
        return `Failed to save key for ${providerId}: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    logoutProvider: async (providerId) => {
      try {
        const removed = await credentials.remove(providerId);
        const rebuildError =
          mainSelection.provider === providerId ? rebuildMainModel() : null;
        if (rebuildError) {
          return `Removed key for ${providerId}, but failed to rebuild current model: ${rebuildError}`;
        }
        if (!removed) {
          return `No saved key for ${providerId}.`;
        }
        return `Removed saved key for ${providerId}.`;
      } catch (error) {
        return `Failed to remove key for ${providerId}: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    listKeys: () => {
      const lines: string[] = [];
      lines.push(`Credentials file: ${credentials.getPath()}`);
      for (const id of providerIdsSorted()) {
        const status = providerKeyStatus(id);
        if (status.status === "local") {
          lines.push(`${id}: local/no-key`);
          continue;
        }
        if (status.status === "env") {
          const envSuffix = status.envName ? ` (${status.envName})` : "";
          const savedSuffix = status.savedMasked ? `, saved ${status.savedMasked}` : "";
          lines.push(`${id}: env${envSuffix}${savedSuffix}`);
          continue;
        }
        if (status.status === "saved") {
          lines.push(`${id}: saved ${status.savedMasked ?? "***"}`);
          continue;
        }
        lines.push(`${id}: missing`);
      }
      return lines.join("\n");
    },
    switchMainModel: (specifier) => {
      const [provider, modelId] = specifier.split("/");
      if (!provider || !modelId) {
        return "Usage: /model <provider>/<model>";
      }
      try {
        const next = createModel("main", config, {
          provider,
          model: modelId,
          temperature: mainSelection.temperature,
          reasoningEffort: mainSelection.reasoningEffort,
        }, modelRuntime);
        model = next.model;
        taskService.setModel(model);
        mainSelection.provider = provider;
        mainSelection.model = modelId;
        ctx.currentMainModel = `${provider}/${modelId}`;
        for (const runtime of runtimes.values()) {
          runtime.state.coreMemoryTopicId = null;
        }
        persistRuntimeState({ mainModel: ctx.currentMainModel });
        // Remember this model on the active key of the provider: switching
        // keys later restores "the model last used with that key".
        const activeKey = credentials.listKeys(provider).find((k) => k.active);
        if (activeKey) {
          void credentials.setKeyLastModel(provider, activeKey.id, ctx.currentMainModel);
        }
        return `Switched main model to ${ctx.currentMainModel} (saved).`;
      } catch (error) {
        return `Model switch failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    getPersistedUiState: () => ({
      currentSessionId:
        typeof runtimeState.currentSessionId === "string" && runtimeState.currentSessionId
          ? runtimeState.currentSessionId
          : null,
      viewTopicBySession:
        runtimeState.viewTopicBySession && typeof runtimeState.viewTopicBySession === "object"
          ? runtimeState.viewTopicBySession
          : {},
    }),
    savePersistedUiState: async (input) => {
      const nextView = {
        ...(runtimeState.viewTopicBySession && typeof runtimeState.viewTopicBySession === "object"
          ? runtimeState.viewTopicBySession
          : {}),
      };
      if (input.viewTopic) {
        nextView[input.viewTopic.sessionId] = input.viewTopic.topicId;
      }
      runtimeState = {
        ...runtimeState,
        ...(input.currentSessionId !== undefined
          ? {
              ...(input.currentSessionId ? { currentSessionId: input.currentSessionId } : {}),
            }
          : {}),
        viewTopicBySession: nextView,
      };
      if (input.currentSessionId === null) {
        delete runtimeState.currentSessionId;
      }
      await saveRuntimeState(dataDirAbs, runtimeState);
    },
    agentConfigGet: (section) => {
      if (section === "keys") {
        return {
          providers: ctx.providerIdsSorted().map((id) => ({
            provider: id,
            keys: ctx.credentials.listKeys(id),
          })),
        };
      }
      if (section === "router") {
        return { mode: ctx.config.router.mode };
      }
      if (section === "search") {
        return {
          proxyURL: ctx.config.search.proxyURL,
          proxyAutoDetect: ctx.config.search.proxyAutoDetect,
        };
      }
      return {
        servers: redactUnknown(ctx.config.mcp.servers),
        states: ctx.mcpManager.listStates().map((s) => ({
          name: s.name,
          transport: s.transport,
          status: s.status,
          toolCount: s.toolCount,
          tools: s.tools.map((t) => t.name),
          error: s.error,
          autoEnforce: s.autoEnforce,
          attachedProject: s.attachedProject,
        })),
      };
    },
    agentConfigSetMcpServers: async (serversRaw) => {
      const existingByName = new Map(ctx.config.mcp.servers.map((s) => [s.name, s]));
      const servers = serversRaw
        .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
        .map((raw) => {
          const name = typeof raw.name === "string" ? raw.name.trim() : "";
          const prev = existingByName.get(name);
          return {
            name,
            command: Array.isArray(raw.command)
              ? raw.command.filter((c): c is string => typeof c === "string" && c.length > 0)
              : undefined,
            url: typeof raw.url === "string" && raw.url.trim() ? raw.url.trim() : undefined,
            enabled: typeof raw.enabled === "boolean" ? raw.enabled : undefined,
            env: prev?.env,
            headers: prev?.headers,
            cwd: prev?.cwd,
            enforceFor: Array.isArray(raw.enforceFor)
              ? raw.enforceFor.filter((p): p is string => typeof p === "string")
              : prev?.enforceFor,
            enforceExtensions: Array.isArray(raw.enforceExtensions)
              ? raw.enforceExtensions.filter((p): p is string => typeof p === "string")
              : prev?.enforceExtensions,
          };
        })
        .filter((s) => s.name.length > 0 && ((s.command?.length ?? 0) > 0 || !!s.url));
      const wanted = new Set(servers.map((s) => s.name));
      for (const state of ctx.mcpManager.listStates()) {
        if (!wanted.has(state.name)) {
          await ctx.mcpManager.removeServer(state.name);
        }
      }
      ctx.config.mcp.servers = servers;
      for (const server of servers) {
        if (server.enabled === false) {
          await ctx.mcpManager.removeServer(server.name);
          continue;
        }
        ctx.mcpManager.addServer(server);
      }
      await patchConfigFile((raw) => {
        const mcp = ensureObject(raw, "mcp");
        mcp.servers = servers;
      });
      ctx.emitMcpChanged();
      return ctx.agentConfigGet("mcp");
    },
    agentConfigSetSearch: async (input) => {
      let proxyURL: string | null = null;
      if (typeof input.proxyURL === "string" && input.proxyURL.trim()) {
        const candidate = input.proxyURL.trim();
        if (!/^(https?|socks5h?):\/\/\S+$/i.test(candidate)) {
          throw new Error("proxyURL must start with http://, https://, socks5:// or socks5h://");
        }
        proxyURL = candidate;
      }
      const proxyAutoDetect =
        typeof input.proxyAutoDetect === "boolean"
          ? input.proxyAutoDetect
          : ctx.config.search.proxyAutoDetect;
      let effectiveProxy = proxyURL;
      if (!effectiveProxy && proxyAutoDetect) {
        effectiveProxy = detectSystemProxy();
      }
      ctx.config.search.proxyURL = effectiveProxy;
      ctx.config.search.proxyAutoDetect = proxyAutoDetect;
      ctx.modelRuntime.proxyURL = effectiveProxy;
      await patchConfigFile((raw) => {
        const search = ensureObject(raw, "search");
        search.proxyURL = proxyURL;
        search.proxyAutoDetect = proxyAutoDetect;
      });
      const rebuildError = ctx.rebuildMainModel();
      ctx.emitConfigChanged(["search"]);
      return {
        proxyURL: effectiveProxy,
        configured: proxyURL,
        proxyAutoDetect,
        ...(rebuildError ? { rebuildError } : {}),
      };
    },
    agentConfigSetRouter: async (mode) => {
      ctx.config.router.mode = mode;
      await patchConfigFile((raw) => {
        const router = ensureObject(raw, "router");
        router.mode = mode;
      });
      ctx.emitConfigChanged(["routerMode"]);
      return ctx.agentConfigGet("router");
    },
    agentConfigAddKey: async (input) => {
      if (!ctx.getProviderState()[input.providerId]) {
        throw new Error("unknown provider");
      }
      const id = await ctx.credentials.addKey(input.providerId, input.key, input.label);
      if (ctx.mainSelection.provider === input.providerId) {
        ctx.rebuildMainModel();
      }
      ctx.emitConfigChanged(["keys"]);
      return {
        provider: input.providerId,
        id,
        keys: ctx.credentials.listKeys(input.providerId),
      };
    },
    shutdown: async () => {
      taskService.stop();
      await Promise.race([
        mcpManager.shutdown(),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    },
  };

  return ctx;
}
