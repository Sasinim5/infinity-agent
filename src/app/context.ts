import { loadConfig, type AgentConfig } from "../config";
import type { ModelOption } from "../cli/commands";
import type { ContextCompositionEntry } from "../context/builder";
import { loadRulesForSession, type LoadedRules } from "../context/rules";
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
import { Router } from "../router/router";
import { openStore, type SessionRow, type TopicRow } from "../store/db";
import { detectWindowsSystemProxy } from "../util/sysproxy";
import { loadRuntimeState, saveRuntimeState } from "../util/runtimeState";
import { TopicService } from "../topics/topics";
import { ToolRegistry, type ConfirmDecision } from "../tools";
import { MemoryService, type LastInjectionDebug } from "../memory/service";
import { createVectorStore } from "../memory/vectors";
import { KbService } from "../kb/service";
import { TaskService } from "../tasks/service";
import { CredentialStore, maskApiKey } from "../auth/credentials";
import { WebClient } from "../tools/web";

export interface RuntimeState {
  currentTopic: TopicRow | null;
  pendingForcedNewTitle: string | null;
  lastContextComposition: ContextCompositionEntry[];
  lastMemoryDebug: LastInjectionDebug | null;
  coreMemoryPrefix: string;
  coreMemoryTopicId: string | null;
  currentMainModel: string;
  auxModel: string;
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
}

function mergeModelMetadata(
  primary: Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean }>,
  fallback: Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean }>,
): Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean }> {
  const out: Record<string, { name?: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean }> = {};
  const ids = new Set([...Object.keys(fallback), ...Object.keys(primary)]);
  for (const id of ids) {
    const p = primary[id] ?? {};
    const f = fallback[id] ?? {};
    out[id] = {
      name: p.name ?? f.name,
      contextWindow: p.contextWindow ?? f.contextWindow,
      maxOutput: p.maxOutput ?? f.maxOutput,
      reasoning: p.reasoning ?? f.reasoning,
    };
  }
  return out;
}

function buildProviderState(
  config: AgentConfig,
  catalog: CatalogSnapshot | null,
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
    const base =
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
    const catalogModels = catalogProvider?.models ?? {};
    const mergedModels = mergeModelMetadata(base.models ?? {}, catalogModels);
    const modelIds = new Set<string>([
      ...Object.keys(mergedModels),
      ...getPresetModelSuggestions(id),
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
      local: id === "ollama" || base.apiKeyEnv === "",
      configuredModelIds: Object.keys(configured?.models ?? {}),
      catalogModelIds: Object.keys(catalogProvider?.models ?? {}),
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
    const modelIds = new Set<string>([
      ...provider.configuredModelIds,
      ...getPresetModelSuggestions(provider.id),
    ]);
    if (includeCatalogModels) {
      for (const modelId of provider.catalogModelIds) {
        modelIds.add(modelId);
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
  readonly config: AgentConfig;
  readonly dataDirAbs: string;
  readonly searchProxySource: "config" | "system" | null;
  readonly logger: JsonlLogger;
  readonly credentials: CredentialStore;
  readonly store: Store;
  readonly modelRuntime: ModelRuntimeContext;
  readonly mainSelection: ModelSelection;
  readonly auxModel: MainModel;
  readonly similarity: SimilarityBackend;
  readonly vectorStore: ReturnType<typeof createVectorStore>;
  readonly memoryService: MemoryService;
  readonly webClient: WebClient;
  readonly topicService: TopicService;
  readonly router: Router;
  readonly taskService: TaskService;
  readonly toolRegistry: ToolRegistry;
  readonly state: RuntimeState;
  /** Interactive prompt; host (CLI/Web) must install an implementation. */
  prompt: (text: string) => Promise<string>;
  getCatalogSnapshot(): CatalogSnapshot | null;
  getProviderState(): Record<string, ResolvedProviderState>;
  getModel(): MainModel;
  getKbService(): KbService;
  getCurrentSession(): SessionRow;
  getLoadedRules(): LoadedRules;
  reloadRules(): Promise<void>;
  switchSession(nextSession: SessionRow): Promise<void>;
  /** Replace the current session reference without side effects (e.g. after rename). */
  setCurrentSession(session: SessionRow): void;
  providerIdsSorted(): string[];
  providerKeyStatus(providerId: string): {
    status: "env" | "saved" | "none" | "local";
    envName: string | null;
    savedMasked: string | null;
  };
  rebuildMainModel(): string | null;
  refreshCatalog(forced: boolean): Promise<string>;
  listModelOptions(filter?: string): { options: ModelOption[]; hiddenCount: number };
  loginProvider(providerId: string): Promise<string>;
  logoutProvider(providerId: string): Promise<string>;
  listKeys(): string;
  switchMainModel(specifier: string): string;
  shutdown(): void;
}

export async function createAppContext(startupCwd: string): Promise<AppContext> {
  const { config, dataDirAbs } = await loadConfig(startupCwd);
  let searchProxySource: "config" | "system" | null = config.search.proxyURL
    ? "config"
    : null;
  if (!config.search.proxyURL && config.search.proxyAutoDetect) {
    const detected = detectWindowsSystemProxy();
    if (detected) {
      config.search.proxyURL = detected;
      searchProxySource = "system";
    }
  }
  const logger = new JsonlLogger(dataDirAbs);
  const credentials = await CredentialStore.load();
  let catalogSnapshot: CatalogSnapshot | null =
    config.catalog.enabled ? loadCatalogCacheSync(dataDirAbs) : null;
  let providerState = buildProviderState(config, catalogSnapshot);

  const modelRuntime: ModelRuntimeContext = {
    resolveProvider: (providerName) => providerState[providerName] ?? null,
    resolveApiKey: (providerName, provider) =>
      credentials.resolveApiKey(
        providerName,
        provider.apiKeyEnv,
        provider.catalogApiKeyEnvs ?? [],
      ).apiKey,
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
  const runtimeState = await loadRuntimeState(dataDirAbs);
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
  const auxModelInfo = createModel("aux", config, undefined, modelRuntime);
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
  let currentSession = store.getOrCreateSession(startupCwd);
  const vectorStore = createVectorStore(
    store.db,
    "embedding" in similarity ? similarity.embedding : null,
  );
  const memoryService = new MemoryService(store, config.memory, vectorStore);
  const kbService = new KbService({
    store,
    fetchApi: {
      fetchText: async (url: string) => {
        const client = new WebClient({
          config: config.search,
          maxOutputChars: config.tools.maxOutputChars,
          allowPrivateUrls: config.web.allowPrivateUrls,
        });
        return client.webFetch(url);
      },
    },
    cwd: currentSession.cwd,
    config: config.kb,
    allowOutsideCwd: config.tools.allowOutsideCwd,
  });
  let loadedRules = await loadRulesForSession(currentSession.cwd, config.rules);
  const webClient = new WebClient({
    config: config.search,
    maxOutputChars: config.tools.maxOutputChars,
    onWebPageFetched: (url, text) => kbService.onWebPageFetched(url, text),
    allowPrivateUrls: config.web.allowPrivateUrls,
    onWarning: (message) => {
      void logger.log("warning", { source: "web", message });
    },
  });
  const topicService = new TopicService({
    store,
    similarity,
    model: auxModel,
    memoryConfig: config.memory,
    showWarnings: (m) => process.stdout.write(`${m}\n`),
  });
  const router = new Router({
    store,
    backend: similarity,
    config: config.router,
    model: auxModel,
  });
  const taskService = new TaskService({
    store,
    model,
    config: config.tasks,
    memoryService,
    resolveKbService: () => kbService,
    agentMaxSteps: config.agent.maxSteps,
    showReasoning: config.showReasoning,
    maxOutputChars: config.tools.maxOutputChars,
    searchConfig: config.search,
    onTaskDoneNotice: (_sessionId, line) => {
      process.stdout.write(`\n${line}\n`);
    },
  });
  taskService.start();

  const state: RuntimeState = {
    currentTopic: store.getMostRecentTopic(currentSession.id),
    pendingForcedNewTitle: null,
    lastContextComposition: [],
    lastMemoryDebug: null,
    coreMemoryPrefix: "",
    coreMemoryTopicId: null,
    currentMainModel: `${initialMainModelInfo.providerName}/${initialMainModelInfo.modelId}`,
    auxModel: `${auxModelInfo.providerName}/${auxModelInfo.modelId}`,
  };

  // Assigned before return; closures below only run after createAppContext resolves.
  let ctx!: AppContext;

  const toolRegistry = new ToolRegistry({
    cwd: currentSession.cwd,
    maxOutputChars: config.tools.maxOutputChars,
    allowOutsideCwd: config.tools.allowOutsideCwd,
    autoApprove: config.tools.autoApprove,
    search: config.search,
    memoryService,
    kbService,
    onWebPageFetched: (url, text) => kbService.onWebPageFetched(url, text),
    webAllowPrivateUrls: config.web.allowPrivateUrls,
    onWebWarning: (message) => {
      void logger.log("warning", { source: "web", message });
    },
    onSpawnTask: async (prompt) => {
      if (!state.currentTopic) {
        return "cannot spawn task without active topic";
      }
      const taskId = taskService.createTask(currentSession.id, state.currentTopic.id, prompt);
      return `queued task #${taskId}`;
    },
    onTaskVerify: (id, verdict, feedback) => taskService.verifyTask(id, currentSession.id, verdict, feedback),
    onTodoRead: () => {
      if (!state.currentTopic) {
        return [];
      }
      return topicService.getTopicTodos(state.currentTopic.id);
    },
    onTodoWrite: (todos) => {
      if (!state.currentTopic) {
        return;
      }
      topicService.setTopicTodos(state.currentTopic.id, todos);
      const refreshed = store.getTopic(state.currentTopic.id);
      if (refreshed) {
        state.currentTopic = refreshed;
      }
    },
    onSnapshotFile: (snap) => {
      const bytes = snap.content === null ? null : new TextEncoder().encode(snap.content);
      store.saveFileSnapshot({
        sessionId: snap.sessionId,
        topicId: snap.topicId,
        userMessageId: snap.userMessageId,
        path: snap.path,
        content: bytes,
      });
    },
    confirm: async (tool, summary): Promise<ConfirmDecision> => {
      while (true) {
        const answer = (
          await ctx.prompt(
            `Allow ${tool} ${summary}? [y]es/[n]o/[a]lways this session: `,
          )
        )
          .trim()
          .toLowerCase();
        if (answer === "y" || answer === "yes") {
          return "yes";
        }
        if (answer === "n" || answer === "no") {
          return "no";
        }
        if (answer === "a" || answer === "always") {
          return "always";
        }
      }
    },
  });

  const reloadRules = async (): Promise<void> => {
    loadedRules = await loadRulesForSession(currentSession.cwd, config.rules);
  };

  const switchSession = async (nextSession: SessionRow): Promise<void> => {
    currentSession = nextSession;
    store.touchSession(nextSession.id);
    const refreshedSession = store.getSession(nextSession.id);
    if (refreshedSession) {
      currentSession = refreshedSession;
    }
    toolRegistry.setCwd(nextSession.cwd);
    kbService.setCwd(nextSession.cwd);
    state.currentTopic = store.getMostRecentTopic(nextSession.id);
    state.pendingForcedNewTitle = null;
    state.coreMemoryTopicId = null;
    state.coreMemoryPrefix = "";
    await reloadRules();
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
      state.currentMainModel = `${next.providerName}/${next.modelId}`;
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
      providerState = buildProviderState(config, catalogSnapshot);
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

  ctx = {
    startupCwd,
    config,
    dataDirAbs,
    searchProxySource,
    logger,
    credentials,
    store,
    modelRuntime,
    mainSelection,
    auxModel,
    similarity,
    vectorStore,
    memoryService,
    webClient,
    topicService,
    router,
    taskService,
    toolRegistry,
    state,
    prompt: async () => {
      throw new Error("AppContext.prompt not initialized by host");
    },
    getCatalogSnapshot: () => catalogSnapshot,
    getProviderState: () => providerState,
    getModel: () => model,
    getKbService: () => kbService,
    getCurrentSession: () => currentSession,
    getLoadedRules: () => loadedRules,
    reloadRules,
    switchSession,
    setCurrentSession: (session) => {
      currentSession = session;
    },
    providerIdsSorted,
    providerKeyStatus,
    rebuildMainModel,
    refreshCatalog,
    listModelOptions: (filter) =>
      listModelOptionsImpl(providerState, credentials, state.currentMainModel, filter),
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
        state.currentMainModel = `${provider}/${modelId}`;
        state.coreMemoryTopicId = null;
        void saveRuntimeState(dataDirAbs, { mainModel: state.currentMainModel });
        return `Switched main model to ${state.currentMainModel} (saved).`;
      } catch (error) {
        return `Model switch failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    shutdown: () => {
      taskService.stop();
    },
  };

  return ctx;
}
