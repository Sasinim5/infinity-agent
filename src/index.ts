import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { loadConfig, type AgentConfig } from "./config";
import { executeCommand, type ModelOption } from "./cli/commands";
import { buildMainContext, type ContextCompositionEntry } from "./context/builder";
import { loadRulesForSession, type LoadedRules } from "./context/rules";
import { runContaminationCheck } from "./debug/check";
import { createSimilarityBackend } from "./embed/index";
import { JsonlLogger } from "./log/jsonl";
import type { Usage } from "./model/port";
import type {
  ModelSelection,
  ModelRuntimeContext,
  RuntimeProviderConfig,
} from "./model/factory";
import { createModel } from "./model/factory";
import {
  getProviderPreset,
  PROVIDER_PRESET_NAMES,
  getPresetModelSuggestions,
} from "./model/presets";
import {
  isCatalogStale,
  loadCatalogCacheSync,
  refreshCatalogCache,
  type CatalogSnapshot,
} from "./model/catalog";
import { Router } from "./router/router";
import { openStore, type SessionRow, type TopicRow } from "./store/db";
import { estimateTokens } from "./util/tokens";
import { endsWithQuestion, normalizeText } from "./util/text";
import { detectWindowsSystemProxy } from "./util/sysproxy";
import { loadRuntimeState, saveRuntimeState } from "./util/runtimeState";
import { formatStatusLine, printTopicSwitch } from "./cli/status";
import { TopicService, parseTopicTodos, type TopicTodoItem } from "./topics/topics";
import { ToolRegistry, type ConfirmDecision } from "./tools";
import { runAgentLoop } from "./agent/loop";
import { MemoryService, type LastInjectionDebug } from "./memory/service";
import { createVectorStore } from "./memory/vectors";
import { KbService } from "./kb/service";
import { TaskService } from "./tasks/service";
import { CredentialStore, maskApiKey } from "./auth/credentials";
import {
  WebClient,
  isToolErrorSearchTrigger,
  shellErrorLine,
  shouldTriggerWebGrounding,
} from "./tools/web";

interface RuntimeState {
  currentTopic: TopicRow | null;
  pendingForcedNewTitle: string | null;
  lastContextComposition: ContextCompositionEntry[];
  lastMemoryDebug: LastInjectionDebug | null;
  coreMemoryPrefix: string;
  coreMemoryTopicId: string | null;
  currentMainModel: string;
  auxModel: string;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function normalizeForcedTitle(raw: string | null): string | undefined {
  if (raw === null) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function truncateForStorage(text: string, maxChars = 20000): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} chars]`;
}

function formatMemoryList(rows: Array<{
  id: number;
  type: string;
  status: string;
  scope: string;
  createdAt: string;
  content: string;
}>): string {
  if (rows.length === 0) {
    return "(no memory items)";
  }
  const ageText = (iso: string): string => {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) {
      return "unknown";
    }
    const days = Math.max(0, Math.floor((Date.now() - ts) / (1000 * 60 * 60 * 24)));
    if (days === 0) {
      return "today";
    }
    return `${days}d`;
  };
  return rows
    .map(
      (row) =>
        `${row.id} | ${row.type} | ${row.status} | ${row.scope} | ${ageText(row.createdAt)} | ${row.content}`,
    )
    .join("\n");
}

function formatTaskList(rows: Array<{
  id: number;
  status: string;
  topic_id: string;
  created_at: string;
  updated_at: string;
  prompt: string;
}>): string {
  if (rows.length === 0) {
    return "(no tasks)";
  }
  return rows
    .map(
      (row) =>
        `#${row.id} [${row.status}] ${row.topic_id} ${row.created_at} :: ${row.prompt.slice(0, 80)}`,
    )
    .join("\n");
}

function formatTodoList(todos: TopicTodoItem[]): string {
  if (todos.length === 0) {
    return "(no todo items)";
  }
  return todos
    .map((todo, index) => `${index + 1}. [${todo.status}] ${todo.content}`)
    .join("\n");
}

function formatRulesSummary(rules: LoadedRules): string {
  if (!rules.enabled) {
    return "rules: disabled";
  }
  if (rules.files.length === 0) {
    return "rules: (none loaded)";
  }
  const lines = rules.files.map(
    (file, index) => `${index + 1}. ${file.path} (~${file.tokenEstimate} tok)`,
  );
  if (rules.truncatedCount > 0) {
    lines.push(
      `omitted: ${rules.truncatedCount} file(s), ~${rules.truncatedTokenEstimate} tok (budget ${rules.maxTokens})`,
    );
  }
  return lines.join("\n");
}

interface ResolvedProviderState extends RuntimeProviderConfig {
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

function listModelOptions(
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

async function main(): Promise<void> {
  const startupCwd = resolve(process.cwd());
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

  const rl = createInterface({
    input: stdin,
    output: stdout,
    terminal: true,
  });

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
          await rl.question(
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

  process.stdout.write(
    [
      `Infinity Agent M0`,
      `model(main)=${state.currentMainModel}`,
      `model(aux)=${state.auxModel}`,
      `similarity=${similarity.name}`,
      `routing=${config.router.mode}`,
      `search-proxy=${config.search.proxyURL ?? "off"}${searchProxySource === "system" ? " (system)" : ""}`,
      `session=${currentSession.id} (${currentSession.title})`,
      `cwd=${currentSession.cwd}`,
      `data=${dataDirAbs}`,
      "Type /help for commands.",
      "",
    ].join("\n"),
  );
  if (!model.available) {
    process.stdout.write(
      `[warn] API key missing for ${mainSelection.provider}. Run /login ${mainSelection.provider} to save your API key.\n`,
    );
  }

  let shouldExit = false;
  let streamingAbort: AbortController | null = null;
  rl.on("SIGINT", () => {
    if (streamingAbort) {
      streamingAbort.abort();
      process.stdout.write("\n[stream aborted]\n");
    } else {
      shouldExit = true;
      rl.close();
    }
  });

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

  while (!shouldExit) {
    let line = "";
    try {
      line = await rl.question("> ");
    } catch (error) {
      if (isAbortError(error)) {
        continue;
      }
      shouldExit = true;
      break;
    }
    const input = line.trim();
    if (!input) {
      continue;
    }

    const cmd = await executeCommand(input, {
      store,
      getSession: () => currentSession,
      state,
      routingMode: config.router.mode,
      setCurrentTopic: (topic) => {
        state.currentTopic = topic;
        state.coreMemoryTopicId = null;
        store.touchTopic(topic.id);
      },
      setPendingForcedNewTitle: (value) => {
        state.pendingForcedNewTitle = value;
      },
      logEvent: async (event, payload) => {
        await logger.log(event, {
          session_id: currentSession.id,
          ...payload,
        });
      },
      refreshTopic: async (topicId) => {
        await topicService.refreshTopicRepresentation(topicId);
      },
      contaminationCheck: async () =>
        runContaminationCheck({
          model: auxModel,
          store,
          sessionId: currentSession.id,
          currentTopic: state.currentTopic,
        }),
      memoryList: (query) => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        return formatMemoryList(memoryService.listFacts(state.currentTopic.id, currentSession.cwd, query));
      },
      memoryForget: (id) => {
        memoryService.forgetFact(id);
        return `Forgot memory #${id}.`;
      },
      memoryConfirm: (id) => {
        memoryService.confirmFact(id);
        return `Confirmed memory #${id}.`;
      },
      decide: (id) => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        const confirmed = memoryService.confirmLatestProposedDecision(state.currentTopic.id, id);
        return confirmed ? `Confirmed decision #${confirmed}.` : "No proposed decision found.";
      },
      debugMemory: () => {
        if (!state.lastMemoryDebug) {
          return "No memory injection yet.";
        }
        return JSON.stringify(state.lastMemoryDebug, null, 2);
      },
      getModelStatus: () => ({
        main: state.currentMainModel,
        aux: state.auxModel,
      }),
      prompt: (text) => rl.question(text),
      listModelOptions: (filter) =>
        listModelOptions(providerState, credentials, state.currentMainModel, filter),
      refreshModelCatalog: () => refreshCatalog(true),
      listKnownProviders: () =>
        providerIdsSorted().map((id) => {
          const status = providerKeyStatus(id);
          return {
            id,
            keyStatus: status.status,
          };
        }),
      loginProvider: async (providerId) => {
        const provider = providerState[providerId];
        if (!provider) {
          return `Unknown provider "${providerId}".`;
        }
        if (provider.local) {
          return `${providerId} does not require an API key.`;
        }
        const apiKey = (await rl.question("API key: ")).trim();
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
      memoryReindex: async () => {
        await memoryService.reindexVectors();
        return "Memory vector reindex queued.";
      },
      taskCreate: (prompt) => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        const id = taskService.createTask(currentSession.id, state.currentTopic.id, prompt);
        return `Queued task #${id}.`;
      },
      taskList: () => {
        return formatTaskList(taskService.listTasks(currentSession.id));
      },
      taskShow: (id) => {
        const task = taskService.getTask(id, currentSession.id);
        if (!task) {
          return "Task not found.";
        }
        return [
          `#${task.id} [${task.status}] topic=${task.topic_id}`,
          `created=${task.created_at}`,
          `updated=${task.updated_at}`,
          "",
          task.result ?? "(no result yet)",
        ].join("\n");
      },
      taskCancel: (id) => taskService.cancelTask(id, currentSession.id),
      kbHandle: async (args) => {
        if (args.length === 0) {
          const rows = kbService.listDomains();
          if (rows.length === 0) {
            return "(no kb domains)";
          }
          return rows
            .map(
              (row) =>
                `${row.name} (#${row.id}) L1=${row.level1} L2=${row.level2} L3=${row.level3} chunks=${row.chunks}/${row.capacity}`,
            )
            .join("\n");
        }
        const sub = args[0]?.toLowerCase();
        if (sub === "domain" && args[1]?.toLowerCase() === "add") {
          const name = args[2] ?? "";
          const seeds = args.slice(3);
          if (!name || seeds.length === 0) {
            return "Usage: /kb domain add <name> <seed-url-or-host>...";
          }
          return kbService.addDomain(name, seeds);
        }
        if (sub === "ingest") {
          const pathArg = args[1];
          const domain = args[2];
          if (!pathArg) {
            return "Usage: /kb ingest <path> [domain]";
          }
          return kbService.ingestPath(pathArg, domain);
        }
        if (sub === "add") {
          const url = args[1];
          const domain = args[2];
          if (!url) {
            return "Usage: /kb add <url> [domain]";
          }
          return kbService.addUrl(url, domain);
        }
        if (sub === "outline") {
          const domain = args[1];
          const url = args[2];
          if (!domain || !url) {
            return "Usage: /kb outline <domain> <url>";
          }
          return kbService.outline(domain, url);
        }
        if (sub === "pin") {
          const id = Number.parseInt(args[1] ?? "", 10);
          if (!Number.isFinite(id)) {
            return "Usage: /kb pin <id>";
          }
          return kbService.setNodePinned(id, true);
        }
        if (sub === "forget") {
          const id = Number.parseInt(args[1] ?? "", 10);
          if (!Number.isFinite(id)) {
            return "Usage: /kb forget <id>";
          }
          return kbService.forgetNode(id);
        }
        if (sub === "status") {
          const id = Number.parseInt(args[1] ?? "", 10);
          const status = (args[2] ?? "") as "ok" | "needs_review";
          if (!Number.isFinite(id) || (status !== "ok" && status !== "needs_review")) {
            return "Usage: /kb status <id> ok|needs_review";
          }
          return kbService.setNodeStatus(id, status);
        }
        return "Usage: /kb | /kb domain add <name> <seed...> | /kb ingest <path> [domain] | /kb add <url> [domain] | /kb outline <domain> <url> | /kb pin <id> | /kb forget <id> | /kb status <id> ok|needs_review";
      },
      showRules: () => formatRulesSummary(loadedRules),
      reloadRules: async () => {
        await reloadRules();
        return `rules reloaded\n${formatRulesSummary(loadedRules)}`;
      },
      showTodo: () => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        return formatTodoList(topicService.getTopicTodos(state.currentTopic.id));
      },
      compactNow: async () => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        const result = await topicService.compactNow(state.currentTopic.id);
        const refreshed = store.getTopic(state.currentTopic.id);
        if (refreshed) {
          state.currentTopic = refreshed;
        }
        if (!result.ok) {
          return `compaction skipped: ${result.reason ?? "no-op"}`;
        }
        if (result.factsExtracted > 0) {
          state.coreMemoryTopicId = null;
        }
        return `compacted ${result.compactedMessages} messages, extracted ${result.factsExtracted} facts`;
      },
      sessionList: () => {
        const sessions = store.listSessions();
        if (sessions.length === 0) {
          return "(no sessions)";
        }
        return sessions
          .map((item, index) => {
            const marker = item.id === currentSession.id ? "*" : " ";
            return `${marker} ${index + 1}) ${item.id} | ${item.title} | ${item.cwd}`;
          })
          .join("\n");
      },
      sessionNew: async (pathInput, title) => {
        const nextCwd = resolve(currentSession.cwd, pathInput);
        const created = store.createSession(nextCwd, title);
        await switchSession(created);
        return `session ${created.id} (${created.title})`;
      },
      sessionSwitch: async (selector) => {
        const sessions = store.listSessions();
        let target: SessionRow | null = null;
        if (/^\d+$/.test(selector)) {
          const index = Number.parseInt(selector, 10) - 1;
          if (index >= 0 && index < sessions.length) {
            target = sessions[index];
          }
        } else {
          target = store.findSessionByIdPrefix(selector);
        }
        if (!target) {
          return "Session not found.";
        }
        await switchSession(target);
        return `switched to session ${target.id} (${target.title})`;
      },
      sessionRename: async (title) => {
        store.renameSession(currentSession.id, title);
        const refreshed = store.getSession(currentSession.id);
        if (refreshed) {
          currentSession = refreshed;
        }
        return `renamed session to ${title}`;
      },
      undoLastTurn: async () => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        const userMessageId = store.getLastUserMessageId(state.currentTopic.id);
        if (!userMessageId) {
          return "No user turn found.";
        }
        const snapshots = store.getSnapshotsForTurn(state.currentTopic.id, userMessageId);
        const unique = new Map<string, Uint8Array | null>();
        for (const snap of snapshots) {
          if (!unique.has(snap.path)) {
            unique.set(snap.path, snap.content);
          }
        }
        if (unique.size === 0) {
          return "No file snapshots for the last user turn.";
        }
        const paths = [...unique.keys()].sort((a, b) => a.localeCompare(b));
        const answer = (
          await rl.question(
            `Restore ${paths.length} file(s)?\n${paths.map((p) => `- ${p}`).join("\n")}\nConfirm [y/N]: `,
          )
        )
          .trim()
          .toLowerCase();
        if (answer !== "y" && answer !== "yes") {
          return "Undo cancelled.";
        }
        for (const path of paths) {
          const absolute = resolve(currentSession.cwd, path);
          const content = unique.get(path) ?? null;
          if (content === null) {
            try {
              await unlink(absolute);
            } catch {
              // ignore
            }
            continue;
          }
          await mkdir(dirname(absolute), { recursive: true });
          await writeFile(absolute, content);
        }
        return `Restored ${paths.length} file(s) from last user turn.`;
      },
    });
    if (cmd.handled) {
      if (cmd.shouldExit) {
        break;
      }
      continue;
    }

    try {
      if (!model.available) {
        process.stdout.write(
          `[error] Missing API key for ${mainSelection.provider}. Run /login ${mainSelection.provider} to save your API key.\n`,
        );
        continue;
      }

      let action: "stay" | "switch" | "create" = "create";
      let topicId: string | null = null;
      let method: "rule" | "similarity" | "llm" | "manual" = "manual";
      let candidates: Array<{ topicId: string; title: string; score: number }> = [];
      let routeReason = "";
      let score: number | null = null;

      if (state.pendingForcedNewTitle !== null) {
        action = "create";
        method = "manual";
        routeReason = "forced_new";
      } else if (config.router.mode === "off") {
        if (state.currentTopic) {
          action = "stay";
          topicId = state.currentTopic.id;
        } else {
          action = "create";
          topicId = null;
        }
        method = "manual";
        routeReason = "routing_off";
      } else {
        const shouldApplyAssistantQuestionStayRule = normalizeText(input).length <= 20;
        const previousAssistantAskedQuestion =
          state.currentTopic !== null
            ? shouldApplyAssistantQuestionStayRule
              ? (() => {
                  const lastAssistant = store.getLastAssistantMessage(
                    state.currentTopic!.id,
                  );
                  return lastAssistant ? endsWithQuestion(lastAssistant.content) : false;
                })()
              : false
            : false;

        const decision = await router.decide({
          sessionId: currentSession.id,
          currentTopicId: state.currentTopic?.id ?? null,
          message: input,
          previousAssistantAskedQuestion,
        });
        action = decision.action;
        topicId = decision.topicId;
        method = decision.method;
        candidates = decision.candidates;
        routeReason = decision.reason;
        score = decision.score;
      }

      let topic: TopicRow | null = state.currentTopic;
      if (action === "create" || !topic || !topicId) {
        const forcedTitle = normalizeForcedTitle(state.pendingForcedNewTitle);
        topic = topicService.createTopic(currentSession.id, input, forcedTitle);
        state.currentTopic = topic;
        topicId = topic.id;
        if (state.pendingForcedNewTitle !== null) {
          method = "manual";
        }
        printTopicSwitch("create", topic.title);
      } else if (action === "switch") {
        const nextTopic = store.getTopic(topicId);
        if (nextTopic) {
          topic = nextTopic;
          state.currentTopic = nextTopic;
          printTopicSwitch("switch", nextTopic.title);
        }
      }
      state.pendingForcedNewTitle = null;

      if (!topic) {
        process.stdout.write("[error] failed to resolve topic.\n");
        continue;
      }

      const decisionId = store.insertRouteDecision({
        sessionId: currentSession.id,
        messageId: null,
        method,
        chosenTopicId: topic.id,
        action,
        candidates,
      });
      if (state.coreMemoryTopicId !== topic.id) {
        state.coreMemoryPrefix = memoryService.buildCoreMemorySystemPrefix(topic, 1000);
        state.coreMemoryTopicId = topic.id;
      }
      const previousUser = store.getLastNUserMessages(topic.id, 1)[0] ?? null;
      const excludedChunkIds = store.getRecentChunkIdsForTopic(topic.id, 6);
      const inboxStart = taskService.consumeTopicInbox(topic.id);
      const turnUserMessage = inboxStart
        ? `[Notifications]\n${inboxStart}\n\n${input}`
        : input;
      const shouldWebPreRetrieve =
        config.search.preRetrieval &&
        config.search.backend !== "off" &&
        shouldTriggerWebGrounding(input);
      const [memoryInjection, kbInjection, webPreRetrieve] = await Promise.all([
        memoryService.buildInjection({
          sessionId: currentSession.id,
          sessionCwd: currentSession.cwd,
          topic,
          userMessage: input,
          previousUserMessage: previousUser?.content ?? null,
          excludeChunkIds: excludedChunkIds,
        }),
        Promise.resolve(kbService.buildInjection({ topicId: topic.id, query: input })),
        shouldWebPreRetrieve
          ? webClient.preRetrieveWebContext(input, new Date())
          : Promise.resolve({ block: "", resultCount: 0, timedOut: false }),
      ]);
      state.lastMemoryDebug = {
        query:
          input.length < 12 && previousUser
            ? `${previousUser.content}\n${input}`
            : input,
        items: memoryInjection.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          score: item.score,
          tokens: estimateTokens(item.text),
        })),
        conflictCheckCount: memoryInjection.conflictCheckCount,
        tokenEstimate: memoryInjection.tokenEstimate,
      };
      const topicTodos = parseTopicTodos(topic);

      const context = buildMainContext({
        store,
        sessionId: currentSession.id,
        topic,
        userMessage: turnUserMessage,
        config: config.context,
        tools: toolRegistry.getSchemas(),
        cwd: currentSession.cwd,
        os: process.platform,
        now: new Date(),
        coreMemoryPrefix: state.coreMemoryPrefix,
        rulesBlock: loadedRules.block,
        webResultsBlock: webPreRetrieve.block,
        injectedMemoryBlock: [kbInjection.block, memoryInjection.injectedBlock]
          .filter((block) => block.trim().length > 0)
          .join("\n\n"),
        confirmedDecisionsBlock: memoryInjection.confirmedBlock,
        pendingVerificationsBlock: taskService.buildPendingVerificationBlock(currentSession.id),
        topicTodos,
        todoTokenBudget: 600,
        persona: config.persona,
        language: config.language,
        modelId: state.currentMainModel,
      });
      state.lastContextComposition = context.composition;

      await logger.log("route_decision", {
        session_id: currentSession.id,
        decision_id: decisionId,
        topic_id: topic.id,
        action,
        method,
        reason: routeReason,
        candidates,
      });
      await logger.log("context_composition", {
        session_id: currentSession.id,
        topic_id: topic.id,
        composition: context.composition,
        token_estimate: context.tokenEstimate,
      });
      await logger.log("memory_injection", {
        session_id: currentSession.id,
        topic_id: topic.id,
        items: memoryInjection.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          score: Number(item.score.toFixed(6)),
        })),
        token_estimate: memoryInjection.tokenEstimate,
      });
      if (kbInjection.count > 0) {
        await logger.log("kb_injection", {
          session_id: currentSession.id,
          topic_id: topic.id,
          count: kbInjection.count,
          token_estimate: kbInjection.tokenEstimate,
        });
      }
      if (webPreRetrieve.resultCount > 0 || webPreRetrieve.timedOut) {
        await logger.log("web_injection", {
          session_id: currentSession.id,
          topic_id: topic.id,
          result_count: webPreRetrieve.resultCount,
          timed_out: webPreRetrieve.timedOut,
        });
      }

      const userMessageId = store.addMessage({
        sessionId: currentSession.id,
        topicId: topic.id,
        role: "user",
        content: input,
        tokenEstimate: estimateTokens(input),
      });
      store.attachMessageToRouteDecision(decisionId, userMessageId);
      const userRememberIntent = memoryService.hasRememberPhrase(input);
      toolRegistry.setTurnContext({
        sessionId: currentSession.id,
        topicId: topic.id,
        userMessageId,
        sessionCwd: currentSession.cwd,
        userMessage: input,
        userRememberIntent,
      });

      streamingAbort = new AbortController();
      let answer = "";
      let reasoning = "";
      let usage: Usage | undefined;
      let steps = 1;
      let toolCalls = 0;
      const toolErrorSearchSeen = new Set<string>();
      try {
        const loopResult = await runAgentLoop({
          model,
          tools: toolRegistry,
          baseMessages: context.messages,
          maxSteps: config.agent.maxSteps,
          signal: streamingAbort.signal,
          showReasoning: config.showReasoning,
          onContent: (text) => {
            process.stdout.write(text);
          },
          onReasoning: (text) => {
            process.stdout.write(text);
          },
          onToolTrace: (text) => {
            process.stdout.write(`\n${text}\n`);
          },
          onToolEvent: async (event) => {
            await logger.log("tool_call", {
              session_id: currentSession.id,
              topic_id: topic.id,
              step: event.step,
              name: event.name,
              args_summary:
                event.argumentsText.length > 200
                  ? `${event.argumentsText.slice(0, 200)}...`
                  : event.argumentsText,
              ok: !event.isError,
              duration_ms: event.durationMs,
            });
            store.insertToolEvent({
              sessionId: currentSession.id,
              topicId: topic.id,
              userMessageId,
              step: event.step,
              toolName: event.name,
              argumentsText: truncateForStorage(event.argumentsText),
              result: truncateForStorage(event.result),
              isError: event.isError,
            });
          },
          consumeNotifications: async () => taskService.consumeTopicInbox(topic.id),
          enrichToolError: async ({ toolName, result }) => {
            if (!config.search.onToolError || toolName !== "shell") {
              return null;
            }
            if (!isToolErrorSearchTrigger(result)) {
              return null;
            }
            const firstLine = shellErrorLine(result);
            if (!firstLine) {
              return null;
            }
            const query = firstLine.slice(0, 150);
            if (toolErrorSearchSeen.has(query)) {
              return null;
            }
            const results = await webClient.webSearch(query, 3);
            if (results.length === 0) {
              return null;
            }
            toolErrorSearchSeen.add(query);
            return [
              "Related search results:",
              ...results.map((item) => `- ${item.title}\n  ${item.url}\n  ${item.snippet}`),
            ].join("\n");
          },
        });
        answer = loopResult.finalText;
        reasoning = loopResult.finalReasoning;
        usage = loopResult.usage;
        steps = loopResult.steps;
        toolCalls = loopResult.toolCalls;
      } catch (error) {
        if (!isAbortError(error)) {
          const message = error instanceof Error ? error.message : String(error);
          process.stdout.write(`\n[error] ${message}\n`);
          await logger.log("error", {
            session_id: currentSession.id,
            stage: "stream",
            message,
          });
        }
      } finally {
        streamingAbort = null;
        toolRegistry.setTurnContext(null);
      }
      process.stdout.write("\n");

      let assistantMessageId: number | null = null;
      if (answer.trim()) {
        assistantMessageId = store.addMessage({
          sessionId: currentSession.id,
          topicId: topic.id,
          role: "assistant",
          content: answer,
          reasoning: reasoning || null,
          tokenEstimate: estimateTokens(answer),
        });
      }
      if (answer.trim()) {
        memoryService.insertExchangeChunk({
          sessionId: currentSession.id,
          topicId: topic.id,
          userMessageId,
          assistantMessageId,
          userText: input,
          assistantText: answer,
          cwd: currentSession.cwd,
        });
      }
      if (memoryService.hasConfirmationPhrase(input)) {
        const allTopicMessages = store.getAllTopicMessages(topic.id);
        memoryService.confirmRecentTopicProposedDecisions(topic.id, allTopicMessages);
      }

      await topicService.refreshTopicRepresentation(topic.id);
      topicService.scheduleTopicCardUpdate(topic.id);
      topicService.maybeStartBackgroundCompaction(topic.id);

      const latestTopic = store.getTopic(topic.id);
      if (latestTopic) {
        state.currentTopic = latestTopic;
      }
      const compactedFacts = topicService.consumeCompactionNotice(topic.id);
      if (compactedFacts > 0) {
        state.coreMemoryTopicId = null;
      }

      const status = formatStatusLine({
        sessionTitle: currentSession.title,
        sessionCwd: currentSession.cwd,
        topicTitle: state.currentTopic?.title ?? topic.title,
        score,
        method,
        steps,
        toolCalls,
        contextTokens: context.tokenEstimate,
        usageIn: usage?.inputTokens,
        usageOut: usage?.outputTokens,
        memoryItems: memoryInjection.injectedCount,
        kbItems: kbInjection.count,
        conflictCheckCount: memoryInjection.conflictCheckCount,
        compactedFacts,
        modelId: state.currentMainModel,
        webResults: webPreRetrieve.resultCount,
        webTimedOut: webPreRetrieve.timedOut,
      });
      process.stdout.write(`${status}\n`);

      await logger.log("usage", {
        session_id: currentSession.id,
        topic_id: topic.id,
        usage,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(`[error] ${message}\n`);
      await logger.log("error", {
        session_id: currentSession.id,
        stage: "turn",
        message,
      });
    }
  }

  taskService.stop();
  rl.close();
  process.stdout.write("Bye.\n");
}

void main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
