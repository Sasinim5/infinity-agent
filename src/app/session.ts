import { buildMainContext } from "../context/builder";
import { loadRulesForSession, type LoadedRules } from "../context/rules";
import { buildSelfConfigBlock } from "../context/selfconfig";
import type { ImageContent, Usage } from "../model/port";
import type { ArbitrationVerdict, EndorsementCandidate } from "../memory/service";
import { recordFailureObservation, resolveFailureObservationOnSuccess } from "../memory/failureObservation";
import type { SessionRow, TopicRow } from "../store/db";
import { estimateTokens } from "../util/tokens";
import { createHash } from "node:crypto";
import { redactSecrets } from "../util/redact";
import { endsWithQuestion, extractFirstJsonObject, normalizeText, tokenizeHybrid } from "../util/text";
import { formatStatusLine } from "../cli/status";
import { parseTopicTodos } from "../topics/topics";
import { ToolRegistry, type ConfirmDecision } from "../tools";
import { KbService } from "../kb/service";
import { WebClient } from "../tools/web";
import { runAgentLoop } from "../agent/loop";
import { parseAppliesToPattern } from "../memory/conventions";
import { TurnTimingCollector, type TurnTimingSummary } from "../util/turnTiming";
import {
  compactTurnSegments,
  parsePendingItemSegment,
  pushTextSegment,
  renderToolTrace,
  stripAutoToolTrace,
  type PersistedTurnSegment,
} from "./turnSegments";
import {
  isToolErrorSearchTrigger,
  shellErrorLine,
  shouldTriggerWebGrounding,
} from "../tools/web";
import { performance } from "node:perf_hooks";
import {
  isAbortError,
  normalizeForcedTitle,
  truncateForStorage,
  type AppContext,
  type RuntimeState,
} from "./context";
import {
  DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
  DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
  resolveLoopPruneConfig,
  type AgentConfig,
} from "../config";
import type { openStore } from "../store/db";

export interface RouteDecidedInfo {
  action: "create" | "switch";
  title: string;
  topicId: string;
  via: "rule" | "similarity" | "llm" | "manual";
  score: number | null;
  routeDecisionId: number;
}

export interface TopicResolvedInfo {
  action: "stay" | "create" | "switch";
  topicId: string;
  via: "rule" | "similarity" | "llm" | "manual";
  score: number | null;
  routeDecisionId: number;
}

export interface MemoryInjectedInfo {
  items: Array<{ id: number; kind: string; score: number; tokens: number; label: string }>;
  conflictCheckCount: number;
  tokenEstimate: number;
}

export interface ToolCallEventInfo {
  step: number;
  name: string;
  argumentsText: string;
  result: string;
  isError: boolean;
  durationMs: number;
}

export interface TurnEvents {
  onContent(text: string): void;
  onReasoning(text: string): void;
  onToolTrace(text: string): void;
  /** Fired before a tool executes (Web tool.start). */
  onToolStart?(info: ToolCallStartInfo): void;
  /** Optional observer; persistence (log + store) always happens inside the runtime. */
  onToolEvent?(event: ToolCallEventInfo): void | Promise<void>;
  onModelRequestStart?(input: { step: number }): void;
  onModelRequestControl?(input: { step: number; abort: () => void }): void;
  onModelFirstDelta?(input: {
    step: number;
    kind: "content" | "reasoning" | "tool_call";
  }): void;
  onModelRequestEnd?(input: { step: number }): void;
  onRouteDecided(info: RouteDecidedInfo): void;
  onTopicResolved?(info: TopicResolvedInfo): void;
  onMemoryInjected(info: MemoryInjectedInfo): void;
  /** A todo_write just changed this topic's todos — push a UI refresh. */
  onTodosChanged?(topicId: string): void;
  /** log_for_user wrote/resolved pending user items — refresh UI badge/list. */
  onPendingItemsChanged?(topicId: string, openCount: number): void;
  onStatus(line: string): void;
  /** Steer messages queued while the turn ran but never consumed (turn ended first). */
  onSteerLeftover?(texts: Array<{ text: string; origin: "user" | "system" }>): void;
  /** Per-turn timing summary. */
  onTiming?(timing: TurnTimingSummary): void;
  /** Pre-formatted notice line (replaces scattered stdout writes). */
  onNotice(text: string): void;
  confirm(
    tool: string,
    summary: string,
    args: Record<string, unknown>,
  ): Promise<ConfirmDecision>;
}

function resolveContextWindowForSpec(
  providerState: ReturnType<AppContext["getProviderState"]>,
  spec: string,
): number | null {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash >= spec.length - 1) {
    return null;
  }
  const providerId = spec.slice(0, slash);
  const modelId = spec.slice(slash + 1);
  const window = providerState[providerId]?.models?.[modelId]?.contextWindow;
  if (typeof window === "number" && window > 0) {
    return Math.floor(window);
  }
  return null;
}

export interface ToolCallStartInfo {
  callId: string;
  name: string;
  argumentsText: string;
  /** Approval badge computed by the EXECUTING turn's registry (parallel turns
      have their own registries — the session-shared one may disagree). */
  badge?: "auto" | "always" | "once";
}

export function createKbServiceForCwd(input: {
  store: Awaited<ReturnType<typeof openStore>>;
  config: AgentConfig;
  cwd: string;
}): KbService {
  const { store, config, cwd } = input;
  return new KbService({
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
    cwd,
    config: config.kb,
    allowOutsideCwd: config.tools.allowOutsideCwd,
  });
}

export class SessionRuntime {
  readonly state: RuntimeState;
  toolRegistry!: ToolRegistry;
  readonly kbService: KbService;
  readonly webClient: WebClient;
  session: SessionRow;
  loadedRules: LoadedRules;
  private activeTurn: AbortController | null = null;
  private turnEvents: TurnEvents | null = null;
  /** Abort controllers of parallel (explicit-topic) turns, keyed by topicId. */
  private readonly parallelAborts = new Map<string, AbortController>();
  /** 2B.3: conflicts the main agent flagged in its answer, awaiting the user's
      reply (per topic). Persisted in pending_arbitrations (REVIEW F-10) so a
      restart keeps the arbitration linkage; loaded lazily per topic. */
  private getPendingArbitration(
    topicId: string,
  ): { factIds: number[]; markerText: string; rounds: number } | null {
    const row = this.ctx.store.db
      .query("SELECT fact_ids, marker_text, rounds FROM pending_arbitrations WHERE topic_id = ?1")
      .get(topicId) as { fact_ids: string; marker_text: string; rounds: number } | null;
    if (!row) {
      return null;
    }
    try {
      const factIds = JSON.parse(row.fact_ids) as number[];
      return { factIds, markerText: row.marker_text, rounds: row.rounds };
    } catch {
      return null;
    }
  }

  private setPendingArbitration(
    topicId: string,
    value: { factIds: number[]; markerText: string; rounds: number },
  ): void {
    this.ctx.store.db
      .query(
        "INSERT INTO pending_arbitrations (topic_id, fact_ids, marker_text, rounds, updated_at) VALUES (?1, ?2, ?3, ?4, ?5) " +
          "ON CONFLICT(topic_id) DO UPDATE SET fact_ids = ?2, marker_text = ?3, rounds = ?4, updated_at = ?5",
      )
      .run(topicId, JSON.stringify(value.factIds), value.markerText, value.rounds, new Date().toISOString());
  }

  private deletePendingArbitration(topicId: string): void {
    this.ctx.store.db.query("DELETE FROM pending_arbitrations WHERE topic_id = ?1").run(topicId);
  }

  private constructor(
    private readonly ctx: AppContext,
    session: SessionRow,
    kbService: KbService,
    webClient: WebClient,
    state: RuntimeState,
    loadedRules: LoadedRules,
  ) {
    this.session = session;
    this.kbService = kbService;
    this.webClient = webClient;
    this.state = state;
    this.loadedRules = loadedRules;
  }

  static async create(ctx: AppContext, session: SessionRow): Promise<SessionRuntime> {
    const { config, store, logger, memoryService, topicService, taskService } = ctx;
    const kbService = createKbServiceForCwd({ store, config, cwd: session.cwd });
    kbService.onAutoBuild = (sessionId, domain, reason) => {
      // Standalone: auto-triggered builds must not inject into user topics.
      const taskId = taskService.createStandaloneTask(sessionId, kbService.buildDomainContract(domain));
      void logger.log("kb_autobuild", {
        session_id: sessionId,
        domain: domain.name,
        task_id: taskId,
        reason,
      });
      return taskId;
    };
    const webClient = new WebClient({
      config: config.search,
      maxOutputChars: config.tools.maxOutputChars,
      onWebPageFetched: (url, text) => kbService.onWebPageFetched(url, text),
      allowPrivateUrls: config.web.allowPrivateUrls,
      onWarning: (message) => {
        void logger.log("warning", { source: "web", message });
      },
    });
    const state: RuntimeState = {
      currentTopic: store.getMostRecentTopic(session.id),
      pendingForcedNewTitle: null,
      lastContextComposition: [],
      lastMemoryDebug: null,
      coreMemoryPrefix: "",
      coreMemoryTopicId: null,
    };
    // NOTE: these callbacks capture `runtime` (this instance) deliberately.
    // They must never resolve "the currently active runtime" via a global.
    const runtime = new SessionRuntime(
      ctx,
      session,
      kbService,
      webClient,
      state,
      await loadRulesForSession(session.cwd, config.rules),
    );
    runtime.toolRegistry = runtime.buildToolRegistryForTurn(
      () => runtime.state.currentTopic,
      () => runtime.turnEvents,
    );
    return runtime;
  }

  /**
   * Build a ToolRegistry whose callbacks resolve the given topic/events
   * getters. The session-shared registry uses runtime-level getters; parallel
   * (explicit-topic) turns build one per turn so concurrent turns on different
   * topics never race on shared currentTopic/turnEvents.
   */
  private buildToolRegistryForTurn(
    getTopic: () => TopicRow | null,
    getEvents: () => TurnEvents | null,
  ): ToolRegistry {
    const { config, store, logger, memoryService, topicService, taskService } = this.ctx;
    const session = this.session;
    const kbService = this.kbService;
    return new ToolRegistry({
      cwd: session.cwd,
      maxOutputChars: config.tools.maxOutputChars,
      allowOutsideCwd: config.tools.allowOutsideCwd,
      autoApprove: config.tools.autoApprove,
      readOnlyPaths: config.tools.readOnlyPaths,
      search: config.search,
      memoryService,
      kbService,
      mcpManager: this.ctx.mcpManager,
      autoApproveAll: () => config.tools.autoApproveAll,
      subagentModels: () => this.ctx.getSubagentModels(),
      tasksAllowWrite: config.tasks.allowWrite,
      onModelNoteSave: (spec, note) => {
        this.ctx.store.upsertModelNote(spec, note, "research");
        return `model note saved for ${spec}`;
      },
      onWebPageFetched: (url, text) => kbService.onWebPageFetched(url, text),
      webAllowPrivateUrls: config.web.allowPrivateUrls,
      onWebWarning: (message) => {
        void logger.log("warning", { source: "web", message });
      },
      onSpawnTask: async (prompt, model, batchKey, extra) => {
        const topic = getTopic();
        if (!topic) {
          return "cannot spawn task without active topic";
        }
        const reviewBlock = taskService.errorReviewDispatchBlock(session.id, topic.id);
        if (reviewBlock) {
          throw new Error(reviewBlock);
        }
        const enriched = this.buildTaskContract(session.id, session.cwd, topic.id, prompt, batchKey, extra);
        const taskId = taskService.createTask(
          session.id,
          topic.id,
          enriched,
          model ?? null,
          batchKey ?? null,
          extra?.verificationCommands ?? null,
        );
        return `queued task #${taskId}`;
      },
      onTaskVerify: (id, verdict, feedback) => taskService.verifyTask(id, session.id, verdict, feedback),
      onTaskErrorReview: (id, reviews) => taskService.reviewTaskErrors(id, session.id, reviews),
      onSendTo: async ({ target, content, session: sessionNeedle, priority }) => {
        let targetSession = session;
        if (sessionNeedle) {
          const found =
            store.findSessionByIdPrefix(sessionNeedle) ??
            store.listSessions().find((s) => s.title.toLowerCase().includes(sessionNeedle.toLowerCase())) ??
            null;
          if (!found) {
            return `session not found: ${sessionNeedle}`;
          }
          targetSession = found;
        }
        const topic = store.findTopic(targetSession.id, target);
        if (!topic) {
          return `topic not found in session ${targetSession.title || targetSession.id}: ${target}`;
        }
        store.addInboxMessage({
          targetTopicId: topic.id,
          sender: `session:${session.title || session.id}`,
          priority: priority === "steer" ? "steer" : "info",
          content,
        });
        return `delivered to topic "${topic.title}" (${topic.id}) in session ${targetSession.title || targetSession.id}; injected on that topic's next turn/step`;
      },
      onTodoRead: () => {
        const topic = getTopic();
        if (!topic) {
          return [];
        }
        return topicService.getTopicTodos(topic.id);
      },
      onTodoWrite: (todos) => {
        const topic = getTopic();
        if (!topic) {
          return;
        }
        topicService.setTopicTodos(topic.id, todos);
        getEvents()?.onTodosChanged?.(topic.id);
        const refreshed = store.getTopic(topic.id);
        if (refreshed && this.state.currentTopic?.id === topic.id) {
          this.state.currentTopic = refreshed;
        }
      },
      onLogForUser: ({ kind, summary, chosenDefault, impact, originMessageId }) => {
        const topic = getTopic();
        if (!topic) {
          return "(user-pending ledger unavailable)";
        }
        const itemId = store.addUserPendingItem({
          sessionId: session.id,
          topicId: topic.id,
          kind,
          summary,
          chosenDefault,
          impact,
          originMessageId: originMessageId ?? null,
        });
        const openCount = store.countOpenUserPendingItems(topic.id);
        getEvents()?.onPendingItemsChanged?.(topic.id, openCount);
        return JSON.stringify({
          ok: true,
          pending_id: itemId,
          kind,
          summary,
          chosen_default: chosenDefault ?? null,
          impact: impact ?? null,
          open_count: openCount,
        });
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
      supportsVision: () => this.ctx.getModel().supportsVision === true,
      confirm: async (tool, summary, args): Promise<ConfirmDecision> => {
        const events = getEvents();
        if (!events) {
          return "no";
        }
        return events.confirm(tool, summary, args);
      },
      agentConfig: {
        get: (section) => this.ctx.agentConfigGet(section),
        setMcpServers: (servers) => this.ctx.agentConfigSetMcpServers(servers),
        setSearch: (input) => this.ctx.agentConfigSetSearch(input),
        setRouter: (mode) => this.ctx.agentConfigSetRouter(mode),
        addKey: (input) => this.ctx.agentConfigAddKey(input),
      },
    });
  }

  /** Re-activation steps previously done by switchSession (touch/refresh/reset/reload rules). */
  async activate(): Promise<void> {
    const { store } = this.ctx;
    store.touchSession(this.session.id);
    const refreshedSession = store.getSession(this.session.id);
    if (refreshedSession) {
      this.session = refreshedSession;
    }
    this.state.currentTopic = store.getMostRecentTopic(this.session.id);
    this.state.pendingForcedNewTitle = null;
    this.state.coreMemoryTopicId = null;
    this.state.coreMemoryPrefix = "";
    await this.reloadRules();
  }

  async reloadRules(): Promise<void> {
    this.loadedRules = await loadRulesForSession(this.session.cwd, this.ctx.config.rules);
  }

  /** Abort the in-flight turn(s); pass a topicId to abort only that topic's parallel turn. */
  abortActiveTurn(topicId?: string, reason: "user_stop" | "watchdog_model_stall" = "user_stop"): boolean {
    let aborted = false;
    if (topicId) {
      const ctrl = this.parallelAborts.get(topicId);
      if (ctrl) {
        this.abortReasons.set(topicId, reason);
        ctrl.abort();
        this.parallelAborts.delete(topicId);
        aborted = true;
      }
    }
    if (this.activeTurn) {
      if (this.state.currentTopic?.id) {
        this.abortReasons.set(this.state.currentTopic.id, reason);
      }
      this.activeTurn.abort();
      aborted = true;
    }
    return aborted;
  }

  /**
   * Per-topic steer inboxes: user messages sent while a turn is running.
   * Drained by the agent loop at the next step boundary (consumeNotifications)
   * and injected as a user message; leftovers surface via onSteerLeftover.
   */
  private readonly steerInboxes = new Map<string, Array<{ text: string; origin: "user" | "system" }>>();
  private readonly modelRequestAborters = new Map<string, () => void>();
  private readonly abortReasons = new Map<string, "user_stop" | "watchdog_model_stall">();

  queueSteer(topicId: string, text: string, origin: "user" | "system" = "user"): void {
    const list = this.steerInboxes.get(topicId) ?? [];
    list.push({ text, origin });
    this.steerInboxes.set(topicId, list);
  }

  abortModelRequest(topicId: string): boolean {
    const fn = this.modelRequestAborters.get(topicId);
    if (!fn) {
      return false;
    }
    fn();
    return true;
  }

  private drainSteer(topicId: string): Array<{ text: string; origin: "user" | "system" }> {
    const list = this.steerInboxes.get(topicId);
    if (!list || list.length === 0) {
      return [];
    }
    this.steerInboxes.delete(topicId);
    return list;
  }

  /** F2: assemble the contract the sub-agent actually receives — ② verbatim
      user quotes (program-inserted, unrewriteable), ③ relevant confirmed
      decisions, then the main agent's contract. Verbatim text is
      authoritative: it kills transcription drift at the dispatch gate. */
  private buildTaskContract(
    sessionId: string,
    sessionCwd: string,
    topicId: string,
    prompt: string,
    batchKey: string | null | undefined,
    extra?: { userMessageIds?: number[]; verificationCommands?: string[] },
  ): string {
    const { store, memoryService } = this.ctx;
    const ids = extra?.userMessageIds?.length
      ? extra.userMessageIds
      : batchKey
        ? [Number(batchKey)]
        : [];
    const quotes: string[] = [];
    // REVIEW F-02: quotes are the FULL original messages (no whitespace
    // normalization, no truncation) with id + content hash for auditability.
    for (const id of ids.slice(0, 6)) {
      const msg = store.db
        .query("SELECT role, origin, content, created_at FROM messages WHERE id = ?1 AND session_id = ?2")
        .get(id, sessionId) as { role: string; origin: "user" | "system"; content: string; created_at: string } | null;
      if (msg && msg.role === "user" && msg.origin === "user" && !msg.content.startsWith("[System")) {
        const day = msg.created_at.slice(0, 10);
        const hash = createHash("sha256").update(msg.content).digest("hex").slice(0, 12);
        quotes.push(`- [${day}] (message #${id}, sha256:${hash})\n"""\n${msg.content}\n"""`);
      }
    }
    if (ids.length > 6) {
      quotes.push(`- [note] ${ids.length - 6} further referenced user message(s) not inlined (ids: ${ids.slice(6).join(", ")}) — read them from the messages table if needed.`);
    }
    let decisions: Array<{ id: number; line: string }> = [];
    let experienceLines: string[] = [];
    try {
      const query = prompt.replace(/\s+/g, " ").trim();
      const queryTokens = tokenizeHybrid(query.toLowerCase());
      const overlapScore = (text: string): number => {
        const contentTokens = new Set(tokenizeHybrid(text.toLowerCase()));
        if (contentTokens.size === 0 || queryTokens.length === 0) {
          return 0;
        }
        let overlap = 0;
        for (const token of queryTokens) {
          if (contentTokens.has(token)) {
            overlap += 1;
          }
        }
        return overlap / Math.max(1, queryTokens.length);
      };
      const facts = memoryService.listFacts(topicId, sessionCwd, query, 60);
      decisions = facts
        .filter((f) => f.status === "confirmed")
        .map((f) => ({
          id: f.id,
          score: overlapScore(f.content),
          line: `- ${f.content.replace(/\s+/g, " ").trim().slice(0, 200)}`,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map(({ id, line }) => ({ id, line }));
      const decisionIds = new Set(decisions.map((item) => item.id));

      const wantsShellKnowHow =
        /\b(test|tests|debug|build|compile|run|launch|script|command|powershell|bash|bun)\b|测试|运行|启动|调试|构建|编译|截图/i.test(
          query,
        );
      const conventions = memoryService.listConventions({
        sessionCwd,
        query,
        limit: 30,
      });
      const scopeRank = (scope: string): number => (scope === "project" ? 2 : scope === "user" ? 1 : 0);
      const normalizedText = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
      const candidateRows: Array<{
        id: number;
        status: string;
        type: "convention" | "fact";
        scope: string;
        content: string;
        appliesTo: string[];
        successCount: number;
        failCount: number;
        score: number;
      }> = [];
      const dedupeKeys = new Set<string>();
      const addCandidate = (row: {
        id: number;
        status: string;
        type: "convention" | "fact";
        scope: string;
        content: string;
        appliesTo: string[];
        successCount: number;
        failCount: number;
        score: number;
      }) => {
        if (row.status === "rejected") {
          return;
        }
        if (row.status !== "confirmed" && row.status !== "proposed") {
          return;
        }
        if (row.type === "convention" && row.failCount >= 5 && row.failCount > 2 * row.successCount) {
          return;
        }
        const cleaned = row.content.replace(/\s+/g, " ").trim();
        if (!cleaned) {
          return;
        }
        if (cleaned.startsWith("In this project, `") && cleaned.includes(" failed with:")) {
          return;
        }
        const key = `${row.type}:${row.scope}:${normalizedText(cleaned)}:${row.appliesTo
          .slice()
          .sort()
          .join("|")}`;
        if (dedupeKeys.has(key)) {
          return;
        }
        dedupeKeys.add(key);
        candidateRows.push({ ...row, content: cleaned });
      };
      for (const fact of facts) {
        if (fact.type !== "convention" && fact.type !== "fact") {
          continue;
        }
        addCandidate({
          id: fact.id,
          status: fact.status,
          type: fact.type as "convention" | "fact",
          scope: fact.scope,
          content: fact.content,
          appliesTo: fact.appliesTo,
          successCount: fact.successCount,
          failCount: fact.failCount,
          score:
            overlapScore(fact.content) * 8 +
            (fact.status === "confirmed" ? 4 : 2) +
            (fact.type === "convention" ? 2 : 1) +
            scopeRank(fact.scope),
        });
      }
      if (wantsShellKnowHow) {
        for (const convention of memoryService.listConventions({ sessionCwd, limit: 60 })) {
          const hasShellPattern = convention.appliesTo.some((pattern) => {
            const parsed = parseAppliesToPattern(pattern);
            return parsed?.kind === "tool" && parsed.name === "shell";
          });
          if (!hasShellPattern) {
            continue;
          }
          addCandidate({
            id: convention.id,
            status: convention.status,
            type: "convention",
            scope: convention.scope,
            content: convention.content,
            appliesTo: convention.appliesTo,
            successCount: convention.successCount,
            failCount: convention.failCount,
            score:
              overlapScore(convention.content) * 8 +
              (convention.status === "confirmed" ? 8 : 5) +
              scopeRank(convention.scope),
          });
        }
      }
      for (const convention of conventions) {
        addCandidate({
          id: convention.id,
          status: convention.status,
          type: "convention",
          scope: convention.scope,
          content: convention.content,
          appliesTo: convention.appliesTo,
          successCount: convention.successCount,
          failCount: convention.failCount,
          score:
            overlapScore(convention.content) * 8 +
            (convention.status === "confirmed" ? 7 : 4) +
            scopeRank(convention.scope),
        });
      }
      const selected = candidateRows.sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        const aConfirmed = a.status === "confirmed" ? 1 : 0;
        const bConfirmed = b.status === "confirmed" ? 1 : 0;
        if (bConfirmed !== aConfirmed) {
          return bConfirmed - aConfirmed;
        }
        return b.id - a.id;
      });
      const pickedIds: number[] = [];
      let usedTokens = 0;
      for (const row of selected) {
        if (decisionIds.has(row.id)) {
          continue;
        }
        const statusLabel = row.status === "confirmed" ? "confirmed" : "unverified";
        const hint =
          row.status === "confirmed"
            ? ""
            : " (unverified hint — verify in repo/tool output before relying on it)";
        const appliesToPart =
          row.type === "convention" && row.appliesTo.length > 0
            ? ` applies_to=${row.appliesTo.join(", ")}`
            : "";
        const line = `- [${statusLabel}/${row.type}/${row.scope}] ${row.content}${hint}${appliesToPart} [#${row.id}]`;
        const lineTokens = estimateTokens(`${line}\n`);
        if (experienceLines.length >= 6 || usedTokens + lineTokens > 800) {
          continue;
        }
        experienceLines.push(line);
        pickedIds.push(row.id);
        usedTokens += lineTokens;
      }
      if (pickedIds.length > 0) {
        const pickedSet = new Set(pickedIds);
        const pickedConventions = selected
          .filter((row) => row.type === "convention" && pickedSet.has(row.id))
          .map((row) => row.id);
        const pickedConventionSet = new Set(pickedConventions);
        const pickedFacts = pickedIds.filter((id) => !pickedConventionSet.has(id));
        if (pickedConventions.length > 0) {
          memoryService.markConventionsInjected(pickedConventions);
        }
        if (pickedFacts.length > 0) {
          memoryService.markFactsUsed(pickedFacts);
        }
      }
    } catch {
      decisions = [];
      experienceLines = [];
    }
    const parts: string[] = [];
    if (quotes.length > 0) {
      parts.push(
        "USER REQUIREMENT (verbatim — authoritative; if the contract below conflicts with it, follow this and report the conflict):\n" +
          quotes.join("\n"),
      );
    }
    if (decisions.length > 0) {
      parts.push(
        "CONFIRMED DECISIONS (relevant — do not contradict without reporting why):\n" +
          decisions.map((item) => item.line).join("\n"),
      );
    }
    if (experienceLines.length > 0) {
      parts.push(
        "RELEVANT PROJECT/USER EXPERIENCE (conventions + reusable facts):\n" +
          experienceLines.join("\n"),
      );
    }
    parts.push(prompt);
    return parts.join("\n\n");
  }

  /** 2B.3 arbitration: the aux model judges (adopt_new / keep_old /
      undecided per conflicted entry), the program executes the verdicts in
      one transaction and writes the CR5 resolution record. Undecided entries
      retry on the user's next message, giving up after 2 rounds. */
  private async runConflictArbitration(
    topicId: string,
    session: SessionRow,
    userReply: string,
    events: TurnEvents,
  ): Promise<void> {
    const pending = this.getPendingArbitration(topicId);
    if (!pending) {
      return;
    }
    const { memoryService, logger } = this.ctx;
    const entries = memoryService.getConflictedFacts(pending.factIds);
    if (entries.length === 0) {
      this.deletePendingArbitration(topicId);
      return;
    }
    const proposals = memoryService.findRelatedProposals(
      topicId,
      entries.map((e) => e.id),
    );
    const entryLines = entries.map((e) => `- (${e.id}) [${e.type}/${e.status}] ${e.content}`).join("\n");
    const proposalLines = proposals.length
      ? proposals.map((p) => `- (#${p.id} claims to replace #${p.supersedes_id}) ${p.content}`).join("\n")
      : "(none)";
    const prompt = [
      "You arbitrate conflicts between previously confirmed decisions and the user's latest reply.",
      "",
      "Confirmed entries the main agent flagged as conflicting:",
      entryLines,
      "",
      "Main agent's conflict note (from its last answer):",
      pending.markerText.slice(0, 1200),
      "",
      "User's latest reply (verbatim):",
      userReply.slice(0, 1200),
      "",
      "Still-open proposals claiming to replace one of the entries:",
      proposalLines,
      "",
      'For EACH flagged entry output exactly one verdict: "adopt_new" (the reply supersedes it — provide the canonical wording of the new position, unless one of the proposals above already matches), "keep_old" (the user kept the original), or "undecided" (the reply does not address it).',
      "",
      'Reply with ONLY JSON: {"verdicts":[{"id":<entry id>,"verdict":"adopt_new|keep_old|undecided","canonicalWording":"..."}]}',
    ].join("\n");
    let parsed: { verdicts?: ArbitrationVerdict[] } | null = null;
    try {
      const result = await this.ctx.auxModel.complete(
        [{ role: "user", content: prompt }],
        { maxTokens: 1500 },
      );
      parsed = extractFirstJsonObject(result.text) as { verdicts?: ArbitrationVerdict[] } | null;
    } catch {
      return; // transient aux failure — retry on the user's next message
    }
    const verdicts = parsed?.verdicts;
    if (!Array.isArray(verdicts) || verdicts.length === 0) {
      return;
    }
    const applied = memoryService.applyArbitration({
      topicId,
      sessionCwd: session.cwd,
      entries,
      verdicts,
      userReply,
    });
    await logger.log("conflict_resolution", {
      session_id: session.id,
      topic_id: topicId,
      decided: verdicts.length - applied.remainingFactIds.length,
      remaining: applied.remainingFactIds,
      round: pending.rounds + 1,
    });
    for (const line of applied.lines) {
      events.onNotice(line);
    }
    if (applied.remainingFactIds.length === 0 || pending.rounds + 1 >= 2) {
      this.deletePendingArbitration(topicId);
    } else {
      this.setPendingArbitration(topicId, {
        factIds: applied.remainingFactIds,
        markerText: pending.markerText,
        rounds: pending.rounds + 1,
      });
    }
  }

  private async runEndorsementJudgment(input: {
    topicId: string;
    session: SessionRow;
    userMessage: string;
    previousAssistant: string;
    candidates: EndorsementCandidate[];
  }): Promise<void> {
    if (input.candidates.length === 0) {
      return;
    }
    const { memoryService, logger } = this.ctx;
    const candidateLines = input.candidates
      .map((item) => `- ${item.id} [${item.type}] ${item.content}`)
      .join("\n");
    const prompt = [
      "You judge whether the user's message EXPLICITLY endorses or rejects specific candidate memory items.",
      "",
      "Rules:",
      "- endorsed: user explicitly agrees to that specific item.",
      "- rejected: user explicitly refuses that specific item.",
      "- Questions, hedges, negations, uncertainty, or unrelated replies => neither.",
      "- If unsure, leave it out.",
      "- Only use candidate ids from the list.",
      "",
      "Assistant reply before the user message:",
      input.previousAssistant.slice(0, 1600),
      "",
      "User message (verbatim):",
      input.userMessage.slice(0, 1200),
      "",
      "Candidates:",
      candidateLines,
      "",
      'Return JSON only: {"endorsed":[ids], "rejected":[ids]}',
    ].join("\n");
    let parsed: { endorsed?: unknown; rejected?: unknown } | null = null;
    try {
      const result = await this.ctx.auxModel.complete([{ role: "user", content: prompt }], {
        maxTokens: 1200,
      });
      const jsonText = extractFirstJsonObject(result.text);
      if (!jsonText) {
        return;
      }
      parsed = JSON.parse(jsonText) as { endorsed?: unknown; rejected?: unknown };
    } catch {
      return;
    }
    const toIds = (value: unknown): number[] => {
      if (!Array.isArray(value)) {
        return [];
      }
      const out: number[] = [];
      for (const id of value) {
        if (typeof id !== "number" || !Number.isInteger(id)) {
          continue;
        }
        out.push(id);
      }
      return [...new Set(out)];
    };
    const applied = memoryService.applyEndorsementVerdict({
      candidates: input.candidates,
      endorsed: toIds(parsed?.endorsed),
      rejected: toIds(parsed?.rejected),
    });
    const endorsed = applied.endorsed;
    const rejected = applied.rejected;
    if (endorsed.length > 0 || rejected.length > 0) {
      await logger.log("memory_endorsement", {
        session_id: input.session.id,
        topic_id: input.topicId,
        model: this.ctx.auxModel.modelName,
        candidates: input.candidates.map((item) => item.id),
        endorsed,
        rejected,
      });
    }
  }

  async handleUserMessage(
    input: string,
    events: TurnEvents,
    options?: { forceTopic?: TopicRow | null; images?: ImageContent[]; origin?: "user" | "system" },
  ): Promise<void> {
    const { config, store, logger, memoryService, topicService, router, taskService } = this.ctx;
    const state = this.state;
    const session = this.session;
    const toolRegistry = this.toolRegistry;
    const kbService = this.kbService;
    const webClient = this.webClient;
    const turnTiming = new TurnTimingCollector();
    let timingStatus: TurnTimingSummary["status"] = "ok";
    let timingError: string | undefined;
    let timingTopicId: string | null = null;
    let timingSteps = 0;
    let timingSummary: TurnTimingSummary | null = null;
    const turnSegments: PersistedTurnSegment[] = [];
    const emitNotice = (text: string): void => {
      events.onNotice(text);
      const clean = text.trim();
      if (clean) {
        turnSegments.push({ type: "notice", text: clean });
      }
    };
    const flushTiming = async (): Promise<void> => {
      const summary = turnTiming.finalize({
        status: timingStatus,
        steps: timingSteps,
        error: timingError,
      });
      timingSummary = summary;
      if (timingTopicId) {
        events.onTiming?.(summary);
      }
      try {
        await logger.log("turn_timing", {
          session_id: session.id,
          topic_id: timingTopicId,
          ...summary,
        });
      } catch {
        // timing logging must never break the turn
      }
    };
    try {
      if (!this.ctx.getModel().available) {
        timingStatus = "error";
        timingError = `Missing API key for ${this.ctx.mainSelection.provider}`;
        emitNotice(
          `[error] Missing API key for ${this.ctx.mainSelection.provider}. Run /login ${this.ctx.mainSelection.provider} to save your API key.\n`,
        );
        return;
      }

      let action: "stay" | "switch" | "create" = "create";
      let topicId: string | null = null;
      let method: "rule" | "similarity" | "llm" | "manual" = "manual";
      let candidates: Array<{ topicId: string; title: string; score: number }> = [];
      let routeReason = "";
      let score: number | null = null;

      const forceTopic = options?.forceTopic ?? null;
      const turnOrigin = options?.origin ?? "user";
      // Explicit-topic turns are parallelizable: they get their own registry
      // and never mutate the session-shared currentTopic/coreMemory/turnEvents.
      const parallel = forceTopic !== null;
      let turnTopic: TopicRow | null = forceTopic;
      const registry = parallel
        ? this.buildToolRegistryForTurn(
            () => turnTopic,
            () => events,
          )
        : toolRegistry;
      if (forceTopic) {
        // Explicit topic target (Web message.send with topicId): bypass routing.
        action = state.currentTopic?.id === forceTopic.id ? "stay" : "switch";
        topicId = forceTopic.id;
        method = "manual";
        routeReason = "explicit_topic";
        if (!parallel) {
          state.currentTopic = forceTopic;
        }
      } else if (state.pendingForcedNewTitle !== null) {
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

        const routerStartedAt = performance.now();
        const decision = await router.decide({
          sessionId: session.id,
          currentTopicId: state.currentTopic?.id ?? null,
          message: input,
          previousAssistantAskedQuestion,
        });
        turnTiming.markRouter(performance.now() - routerStartedAt);
        action = decision.action;
        topicId = decision.topicId;
        method = decision.method;
        candidates = decision.candidates;
        routeReason = decision.reason;
        score = decision.score;
      }

      let topic: TopicRow | null = parallel ? forceTopic : state.currentTopic;
      let routeEvent: { action: "create" | "switch"; title: string; topicId: string } | null = null;
      if (action === "create" || !topic || !topicId) {
        const forcedTitle = normalizeForcedTitle(state.pendingForcedNewTitle);
        topic = topicService.createTopic(session.id, input, forcedTitle);
        state.currentTopic = topic;
        turnTopic = topic;
        topicId = topic.id;
        if (state.pendingForcedNewTitle !== null) {
          method = "manual";
        }
        routeEvent = { action: "create", title: topic.title, topicId: topic.id };
      } else if (action === "switch") {
        const nextTopic = store.getTopic(topicId);
        if (nextTopic) {
          topic = nextTopic;
          turnTopic = nextTopic;
          if (!parallel) {
            state.currentTopic = nextTopic;
          }
          routeEvent = { action: "switch", title: nextTopic.title, topicId: nextTopic.id };
        }
      }
      // REVIEW IA-R4-06: only a non-parallel turn may consume the session-level
      // forced-new-topic title; a parallel topic turn must not clear state that
      // belongs to the next normal message.
      if (!parallel) {
        state.pendingForcedNewTitle = null;
      }

      if (!topic) {
        timingStatus = "error";
        timingError = "failed to resolve topic";
        events.onNotice("[error] failed to resolve topic.\n");
        return;
      }
      timingTopicId = topic.id;

      const decisionId = store.insertRouteDecision({
        sessionId: session.id,
        messageId: null,
        method,
        chosenTopicId: topic.id,
        action,
        candidates,
      });
      if (routeEvent) {
        events.onRouteDecided({
          ...routeEvent,
          via: method,
          score,
          routeDecisionId: decisionId,
        });
      }
      events.onTopicResolved?.({
        action,
        topicId: topic.id,
        via: method,
        score,
        routeDecisionId: decisionId,
      });
      let coreMemoryPrefix: string;
      if (state.coreMemoryTopicId === topic.id) {
        coreMemoryPrefix = state.coreMemoryPrefix;
      } else {
        coreMemoryPrefix = memoryService.buildCoreMemorySystemPrefix(topic, 1000);
        if (!parallel) {
          state.coreMemoryPrefix = coreMemoryPrefix;
          state.coreMemoryTopicId = topic.id;
        }
      }
      const previousUser = store.getLastNUserMessages(topic.id, 1)[0] ?? null;
      const previousAssistantForEndorsement = store.getLastAssistantMessage(topic.id)?.content ?? "";
      const excludedChunkIds = store.getRecentChunkIdsForTopic(topic.id, 6);
      // MI1: exclude chunks whose exchange is already inside this turn's
      // history window (far more than the recent-6 heuristic) so memory
      // injection does not duplicate what the model already sees.
      const historyMessageIds = store
        .getRecentTopicMessagesWithinBudget(topic.id, config.context.historyTokenBudget)
        .map((msg) => msg.id);
      const inboxStart = taskService.consumeTopicInbox(topic.id);
      const turnUserMessage = inboxStart
        ? `[Notifications]\n${inboxStart}\n\n${input}`
        : input;
      const userImages = options?.images ?? [];
      const shouldWebPreRetrieve =
        config.search.preRetrieval &&
        config.search.backend !== "off" &&
        shouldTriggerWebGrounding(input);
      const [memoryInjection, kbInjection, webPreRetrieve] = await Promise.all([
        (async () => {
          const startedAt = performance.now();
          try {
            return await memoryService.buildInjection({
              sessionId: session.id,
              sessionCwd: session.cwd,
              topic,
              userMessage: input,
              previousUserMessage: previousUser?.content ?? null,
              excludeChunkIds: excludedChunkIds,
              excludeHistoryMessageIds: historyMessageIds,
            });
          } finally {
            turnTiming.markMemory(performance.now() - startedAt);
          }
        })(),
        (async () => {
          const startedAt = performance.now();
          try {
            return await Promise.resolve(
              kbService.buildInjection({ topicId: topic.id, query: input }),
            );
          } finally {
            turnTiming.markKb(performance.now() - startedAt);
          }
        })(),
        shouldWebPreRetrieve
          ? (async () => {
              const startedAt = performance.now();
              try {
                const result = await webClient.preRetrieveWebContext(input, new Date());
                turnTiming.markWeb({
                  ran: true,
                  ms: performance.now() - startedAt,
                  timedOut: result.timedOut,
                });
                return result;
              } catch (error) {
                turnTiming.markWeb({ ran: true, ms: performance.now() - startedAt });
                throw error;
              }
            })()
          : (() => {
              turnTiming.markWeb({ ran: false });
              return Promise.resolve({ block: "", resultCount: 0, timedOut: false });
            })(),
      ]);
      const injectedItems = memoryInjection.items.map((item) => ({
        id: item.id,
        kind: item.kind,
        score: item.score,
        tokens: estimateTokens(item.text),
        label: item.text.replace(/\s+/g, " ").trim().slice(0, 120),
      }));
      state.lastMemoryDebug = {
        query: memoryInjection.retrievalQuery,
        items: injectedItems,
        conflictCheckCount: memoryInjection.conflictCheckCount,
        tokenEstimate: memoryInjection.tokenEstimate,
      };
      events.onMemoryInjected({
        items: injectedItems,
        conflictCheckCount: memoryInjection.conflictCheckCount,
        tokenEstimate: memoryInjection.tokenEstimate,
      });
      const topicTodos = parseTopicTodos(topic);
      const openPendingItems = store.listOpenUserPendingItems(topic.id, 12);

      const contextBuildStartedAt = performance.now();
      const context = buildMainContext({
        store,
        sessionId: session.id,
        topic,
        userMessage: turnUserMessage,
        userImages,
        config: config.context,
        tools: registry.getSchemas(),
        cwd: session.cwd,
        os: process.platform,
        now: new Date(),
        coreMemoryPrefix,
        rulesBlock: this.loadedRules.block,
        selfConfigBlock: buildSelfConfigBlock({
          configPath: this.ctx.configPath,
          dataDirAbs: this.ctx.dataDirAbs,
        }),
        webResultsBlock: webPreRetrieve.block,
        injectedMemoryBlock: [kbInjection.block, memoryInjection.injectedBlock]
          .filter((block) => block.trim().length > 0)
          .join("\n\n"),
        confirmedDecisionsBlock: memoryInjection.confirmedBlock,
        pendingVerificationsBlock: taskService.buildPendingVerificationBlock(session.id),
        topicTodos,
        todoTokenBudget: 600,
        pendingItems: openPendingItems,
        pendingItemsTokenBudget: 400,
        persona: config.persona,
        language: config.language,
        modelId: this.ctx.currentMainModel,
      });
      turnTiming.markContextBuild(performance.now() - contextBuildStartedAt);
      turnTiming.markEstimatedPromptTokens(context.tokenEstimate);
      state.lastContextComposition = context.composition;

      await logger.log("route_decision", {
        session_id: session.id,
        decision_id: decisionId,
        topic_id: topic.id,
        action,
        method,
        reason: routeReason,
        candidates,
      });
      await logger.log("context_composition", {
        session_id: session.id,
        topic_id: topic.id,
        composition: context.composition,
        token_estimate: context.tokenEstimate,
      });
      await logger.log("memory_injection", {
        session_id: session.id,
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
          session_id: session.id,
          topic_id: topic.id,
          count: kbInjection.count,
          token_estimate: kbInjection.tokenEstimate,
        });
      }
      if (webPreRetrieve.resultCount > 0 || webPreRetrieve.timedOut) {
        await logger.log("web_injection", {
          session_id: session.id,
          topic_id: topic.id,
          result_count: webPreRetrieve.resultCount,
          timed_out: webPreRetrieve.timedOut,
        });
      }

      const userMessageId = store.addMessage({
        sessionId: session.id,
        topicId: topic.id,
        role: "user",
        origin: turnOrigin,
        content: input,
        tokenEstimate: estimateTokens(input) + userImages.length * 1100,
        meta: userImages.length > 0 ? { images: userImages } : undefined,
      });
      store.attachMessageToRouteDecision(decisionId, userMessageId);
      // 2B.3 trigger: a conflict flagged in an earlier turn of this topic is
      // answered by THIS user message — arbitrate in the background. Judgment
      // by the aux model, execution by the program; never blocks this turn.
      if (!parallel && turnOrigin === "user" && this.getPendingArbitration(topic.id)) {
        void this.runConflictArbitration(topic.id, session, input, events).catch(() => {
          // arbitration failure must never break the user's turn
        });
      }
      // Name default-titled topics from the very first user message instead of
      // waiting for the (possibly long) first reply to finish.
      topicService.scheduleTopicCardUpdate(topic.id);
      const userRememberIntent = turnOrigin === "user" && memoryService.hasRememberPhrase(input);
      registry.setTurnContext({
        sessionId: session.id,
        topicId: topic.id,
        userMessageId,
        sessionCwd: session.cwd,
        userMessage: input,
        userRememberIntent,
      });

      const streamingAbort = new AbortController();
      if (parallel) {
        this.parallelAborts.set(topic.id, streamingAbort);
      } else {
        this.activeTurn = streamingAbort;
        this.turnEvents = events;
      }
      let answer = "";
      let reasoning = "";
      let streamedAnswer = "";
      let streamedReasoning = "";
      // Portion of streamedAnswer / turnSegments already persisted as a
      // partial assistant message ahead of a user steer interjection.
      let flushedAnswerLen = 0;
      let flushedSegmentCount = 0;
      let usage: Usage | undefined;
      let steps = 1;
      let toolCalls = 0;
      const toolErrorSearchSeen = new Set<string>();
      const pruneContext = resolveLoopPruneConfig({
        contextWindowTokens: resolveContextWindowForSpec(
          this.ctx.getProviderState(),
          this.ctx.currentMainModel,
        ),
        fallbackTriggerTokens:
          config.context.loopPruneTriggerTokens ?? DEFAULT_LOOP_PRUNE_TRIGGER_TOKENS,
        fallbackTargetTokens:
          config.context.loopPruneTargetTokens ?? DEFAULT_LOOP_PRUNE_TARGET_TOKENS,
        fallbackHardLimitTokens: config.context.loopHardLimitTokens,
        keepRecentToolResults: 6,
      });
      try {
        const loopResult = await runAgentLoop({
          model: this.ctx.getModel(),
          tools: registry,
          baseMessages: context.messages,
          maxSteps: config.agent.maxSteps,
          pruneContext,
          streakWarn: config.agent.streakWarn,
          streakBlock: config.agent.streakBlock,
          onContextPruned: (input) => {
            void logger.log("context_pruned", {
              topic_id: topic.id,
              step: input.step,
              pruned_count: input.prunedCount,
              before_tokens: input.beforeTokens,
              after_tokens: input.afterTokens,
              trigger_tokens: pruneContext.triggerTokens,
              target_tokens: pruneContext.targetTokens,
              keep_recent_tool_results: pruneContext.keepRecentToolResults,
            });
          },
          onContextBudget: (input) => {
            void logger.log("context_budget", {
              topic_id: topic.id,
              step: input.step,
              estimate_tokens: input.estimateTokens,
              hard_limit_tokens: input.hardLimitTokens,
              ok: input.ok,
            });
          },
          onHardLimitDisabled: () => {
            void logger.log("context_budget", {
              topic_id: topic.id,
              action: "hard_limit_disabled",
              reason: "unknown_context_window",
            });
          },
          onStreakTrip: ({ toolName, lastError, lastArgs }) => {
            try {
              recordFailureObservation({
                memoryService,
                topicId: topic.id,
                sessionCwd: session.cwd,
                turnRef: `msg:${userMessageId}`,
                toolName,
                lastArgs,
                lastError,
              });
            } catch {
              // memory write failures never break the turn
            }
          },
          onToolSucceeded: ({ toolName, args }) => {
            try {
              resolveFailureObservationOnSuccess({
                memoryService,
                sessionCwd: session.cwd,
                toolName,
                argsText: args,
              });
            } catch {
              // observation resolution failure never breaks the turn
            }
          },
          conventions: {
            cwd: session.cwd,
            lookup: ({ toolName, paths }) =>
              memoryService.lookupConventions({
                sessionCwd: session.cwd,
                toolName,
                paths,
              }),
            onInjected: (ids) => {
              memoryService.markConventionsInjected(ids);
            },
            onOutcome: (ids, ok) => {
              memoryService.recordConventionOutcome(ids, ok);
            },
          },
          signal: streamingAbort.signal,
          showReasoning: config.showReasoning,
          onContent: (text) => {
            streamedAnswer += text;
            pushTextSegment(turnSegments, text);
            events.onContent(text);
          },
          onReasoning: (text) => {
            streamedReasoning += text;
            events.onReasoning(text);
          },
          onToolTrace: (text) => {
            events.onToolTrace(text);
          },
          onToolStart: (info) => {
            // REVIEW IA-R4-07: the badge must come from the registry that is
            // actually executing this turn (parallel turns own registries).
            let badge: "auto" | "always" | "once" | undefined;
            try {
              const parsed = JSON.parse(info.argumentsText || "{}") as Record<string, unknown>;
              badge = registry.approvalBadge(info.name, parsed);
            } catch {
              badge = undefined;
            }
            events.onToolStart?.({ ...info, badge });
          },
          onModelRequestStart: ({ step }) => {
            timingSteps = Math.max(timingSteps, step);
            turnTiming.markFirstModelRequestStart();
            events.onModelRequestStart?.({ step });
          },
          onModelRequestControl: ({ step, abort }) => {
            this.modelRequestAborters.set(topic.id, abort);
            events.onModelRequestControl?.({ step, abort });
          },
          onModelFirstDelta: ({ step, kind }) => {
            events.onModelFirstDelta?.({ step, kind });
          },
          onModelRequestEnd: (event) => {
            this.modelRequestAborters.delete(topic.id);
            turnTiming.addModelRequest(event);
            events.onModelRequestEnd?.({ step: event.step });
          },
          onToolEvent: async (event) => {
            turnTiming.addToolCall(event.name, event.durationMs);
            turnSegments.push({
              type: "tool",
              callId: `step-${event.step}-${event.name}`,
              tool: event.name,
              argsSummary: event.argumentsText,
              ok: !event.isError,
              durationMs: event.durationMs,
              ...(event.isError
                ? { errorHead: redactSecrets(event.result).slice(0, 300) }
                : {}),
            });
            if (event.name === "log_for_user") {
              const pendingSegment = parsePendingItemSegment(event.result);
              if (pendingSegment) {
                turnSegments.push(pendingSegment);
              }
            }
            await logger.log("tool_call", {
              session_id: session.id,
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
              sessionId: session.id,
              topicId: topic.id,
              userMessageId,
              step: event.step,
              toolName: event.name,
              argumentsText: truncateForStorage(event.argumentsText),
              result: truncateForStorage(event.result),
              isError: event.isError,
              durationMs: event.durationMs,
            });
            await events.onToolEvent?.(event);
          },
          consumeNotifications: async () => {
            // Steer messages (user typed while the turn runs) join the loop at
            // this step boundary; persist them so history keeps the interjection.
            const steers = this.drainSteer(topic.id);
            const parts: string[] = [];
            if (steers.length > 0) {
              // Persist the assistant output produced so far as its own message
              // BEFORE the interjection, so reloaded history keeps the live UI
              // order (answer-so-far → user interjection → rest of the turn).
              const userSteerPresent = steers.some((s) => s.origin !== "system");
              const partialText = streamedAnswer.slice(flushedAnswerLen);
              const partialSegments = turnSegments.slice(flushedSegmentCount);
              if (userSteerPresent && (partialText.trim() || partialSegments.length > 0)) {
                const compactedSegments = compactTurnSegments(partialSegments);
                const partialContent = partialText.trim() ? partialText : "…";
                store.addMessage({
                  sessionId: session.id,
                  topicId: topic.id,
                  role: "assistant",
                  content: partialContent,
                  tokenEstimate: estimateTokens(partialContent) + estimateTokens(renderToolTrace(compactedSegments)),
                  meta: {
                    model: this.ctx.currentMainModel,
                    partialBeforeSteer: true,
                    tokenEstimateIncludesTrace: true,
                    segments: compactedSegments,
                  },
                });
                flushedAnswerLen = streamedAnswer.length;
                flushedSegmentCount = turnSegments.length;
              }
              const userInterjections: string[] = [];
              const supervisorSteers: string[] = [];
              for (const item of steers) {
                store.addMessage({
                  sessionId: session.id,
                  topicId: topic.id,
                  role: "user",
                  origin: item.origin,
                  content: item.text,
                  tokenEstimate: estimateTokens(item.text),
                });
                if (item.origin === "system") {
                  supervisorSteers.push(item.text);
                } else {
                  userInterjections.push(item.text);
                }
              }
              await logger.log("steer_injected", {
                session_id: session.id,
                topic_id: topic.id,
                count: steers.length,
              });
              if (userInterjections.length > 0) {
                parts.push(
                  `[User interjection — the user sent this while you were working; take it into account immediately]\n${userInterjections.join("\n")}`,
                );
              }
              if (supervisorSteers.length > 0) {
                parts.push(
                  `[Supervisor]\nObservations: ${supervisorSteers.join(" | ")}`,
                );
              }
            }
            const inbox = await taskService.consumeTopicInbox(topic.id);
            if (inbox.trim()) {
              parts.push(inbox);
            }
            return parts.join("\n\n");
          },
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
        timingSteps = steps;
        toolCalls = loopResult.toolCalls;
      } catch (error) {
        if (isAbortError(error)) {
          timingStatus = "aborted";
          timingError = "aborted";
        } else {
          timingStatus = "error";
          const message = error instanceof Error ? error.message : String(error);
          timingError = message;
          emitNotice(`\n[error] ${message}\n`);
          await logger.log("error", {
            session_id: session.id,
            stage: "stream",
            message,
          });
        }
      } finally {
        this.modelRequestAborters.delete(topic.id);
        if (parallel) {
          if (this.parallelAborts.get(topic.id) === streamingAbort) {
            this.parallelAborts.delete(topic.id);
          }
        } else {
          this.activeTurn = null;
          this.turnEvents = null;
        }
        registry.setTurnContext(null);
        // Steer messages that arrived too late to be consumed become normal
        // follow-up input (the server re-queues them as a fresh turn).
        const steerLeftover = this.drainSteer(topic.id);
        if (steerLeftover.length > 0) {
          events.onSteerLeftover?.(steerLeftover);
        }
      }
      events.onContent("\n");
      const abortReason = this.abortReasons.get(topic.id);
      this.abortReasons.delete(topic.id);
      const fullAnswerRaw = streamedAnswer.trim() ? streamedAnswer : answer;
      // Safety net: some models imitate the auto-recorded tool-trace block
      // into their reply; strip any such block before persisting/chunking.
      const fullAnswer = stripAutoToolTrace(fullAnswerRaw);
      // When part of the turn was already persisted ahead of a steer, store
      // only the remainder here (the full text still feeds the exchange chunk).
      const persistedAnswer =
        flushedAnswerLen > 0 || flushedSegmentCount > 0
          ? streamedAnswer.slice(flushedAnswerLen)
          : fullAnswer;
      const persistedReasoning = reasoning || streamedReasoning || null;
      const persistedTiming =
        timingSummary ??
        turnTiming.finalize({
          status: timingStatus,
          steps: timingSteps,
          error: timingError,
        });
      timingSummary = persistedTiming;

      // Todo closure guard (program-driven): a finished turn must not leave
      // silent in_progress items — remind so the next action closes them or
      // records the blocker (paired with the Working-norms closure rule).
      if (persistedAnswer.trim()) {
        const openTodos = topicService
          .getTopicTodos(topic.id)
          .filter((t) => t.status === "in_progress" || t.status === "pending");
        if (openTodos.length > 0) {
          emitNotice(
            `${openTodos.length} 条 todo 未关闭——若已完成请 todo_write 收尾；若未完成，请在条目中注明阻塞原因，不要静默离场。`,
          );
        }
      }

      let assistantMessageId: number | null = null;
      if (persistedAnswer.trim()) {
        const kbMetaItems = (kbInjection.block.match(/^\[KB #.*$/gm) ?? [])
          .map((line) => ({
            kind: "kb",
            label: redactSecrets(line.replace(/^\[|\]$/g, "").trim().slice(0, 120)),
          }));
        const assistantMeta = {
          model: this.ctx.currentMainModel,
          injected: {
            count: memoryInjection.injectedCount + kbInjection.count,
            tokens: memoryInjection.tokenEstimate + kbInjection.tokenEstimate,
            items: [
              ...injectedItems.map((item) => ({
                kind: item.kind,
                label: redactSecrets(item.label),
              })),
              ...kbMetaItems,
            ].slice(0, 20),
          },
          mem: memoryInjection.injectedCount,
          conflictCheck: memoryInjection.conflictCheckCount,
          timing: persistedTiming,
          segments: compactTurnSegments(turnSegments.slice(flushedSegmentCount)),
        };
        const trace = renderToolTrace(assistantMeta.segments);
        assistantMessageId = store.addMessage({
          sessionId: session.id,
          topicId: topic.id,
          role: "assistant",
          content: persistedAnswer,
          reasoning: persistedReasoning,
          tokenEstimate: estimateTokens(persistedAnswer) + estimateTokens(trace),
          meta: {
            ...assistantMeta,
            tokenEstimateIncludesTrace: true,
            ...(abortReason ? { watchdogEnded: abortReason === "watchdog_model_stall" } : {}),
          },
        });
      }
      if (fullAnswer.trim()) {
        memoryService.insertExchangeChunk({
          sessionId: session.id,
          topicId: topic.id,
          userMessageId,
          assistantMessageId,
          userText: input,
          assistantText: fullAnswer,
          cwd: session.cwd,
          speakerLabel: turnOrigin === "system" ? "system" : "user",
          source: turnOrigin === "system" ? "system_turn" : undefined,
        });
      }
      if (turnOrigin === "user" && persistedAnswer.trim()) {
        const allTopicMessages = store.getAllTopicMessages(topic.id);
        const oldestTs = memoryService.getUserTurnWindowStart(allTopicMessages);
        if (oldestTs) {
          const candidates = memoryService.listRecentTopicProposedCandidates(topic.id, oldestTs);
          if (candidates.length > 0) {
            void this.runEndorsementJudgment({
              topicId: topic.id,
              session,
              userMessage: input,
              previousAssistant: previousAssistantForEndorsement,
              candidates,
            }).catch(() => {
              // endorsement judgment failure must never break the turn
            });
          }
        }
      }
      // 2B.3 capture: the answer flagged a conflict with injected confirmed
      // decisions — queue an arbitration that runs when the user's reply
      // arrives (triggered at the start of the next turn in this topic).
      if (!parallel && turnOrigin === "user") {
        const markerAt = persistedAnswer.indexOf("⚠ Possible conflict with earlier decisions");
        if (markerAt >= 0) {
          const conflictedIds = memoryInjection.items
            .filter((item) => item.kind === "fact" && item.status === "confirmed")
            .map((item) => item.id);
          if (conflictedIds.length > 0) {
            this.setPendingArbitration(topic.id, {
              factIds: conflictedIds,
              markerText: persistedAnswer.slice(markerAt, markerAt + 2000),
              rounds: 0,
            });
          }
        }
      }
      // Behavioral confirmation (program-driven, no magic words needed): a
      // decision the conversation has relied on for N further user turns
      // without correction is NOT contradicted — CR4/TR1 cap the upgrade at
      // 'not_contradicted' (said, not endorsed); it never becomes 'confirmed'.
      const autoConfirmed = memoryService.autoConfirmSettledDecisions(
        topic.id,
        config.memory.autoConfirmAfterUserTurns,
      );
      if (autoConfirmed.length > 0) {
        await logger.log("memory_auto_confirm", {
          session_id: session.id,
          topic_id: topic.id,
          fact_ids: autoConfirmed,
          threshold: config.memory.autoConfirmAfterUserTurns,
          resulting_status: "not_contradicted",
        });
      }

      await topicService.refreshTopicRepresentation(topic.id);
      topicService.scheduleTopicCardUpdate(topic.id);
      const hasToolSegments = turnSegments.some((s) => s.type === "tool");
      if (fullAnswer.trim() || hasToolSegments) {
        topicService.scheduleWorkingStateUpdate(topic.id, {
          answer: fullAnswer,
          tools: turnSegments
            .filter((s): s is Extract<PersistedTurnSegment, { type: "tool" }> => s.type === "tool")
            .map((s) => ({ tool: s.tool, argsSummary: s.argsSummary, ok: s.ok })),
          todos: topicService.getTopicTodos(topic.id),
        });
      }
      topicService.maybeStartBackgroundCompaction(topic.id);
      const latestTopic = store.getTopic(topic.id);
      if (latestTopic && !parallel) {
        state.currentTopic = latestTopic;
      }
      const compactedFacts = topicService.consumeCompactionNotice(topic.id);
      if (compactedFacts > 0 && !parallel) {
        state.coreMemoryTopicId = null;
      }

      const status = formatStatusLine({
        sessionTitle: session.title,
        sessionCwd: session.cwd,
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
        modelId: this.ctx.currentMainModel,
        webResults: webPreRetrieve.resultCount,
        webTimedOut: webPreRetrieve.timedOut,
      });
      events.onStatus(status);

      await logger.log("usage", {
        session_id: session.id,
        topic_id: topic.id,
        usage,
      });
    } catch (error) {
      timingStatus = "error";
      const message = error instanceof Error ? error.message : String(error);
      timingError = message;
      emitNotice(`[error] ${message}\n`);
      await logger.log("error", {
        session_id: session.id,
        stage: "turn",
        message,
      });
    } finally {
      await flushTiming();
    }
  }
}
