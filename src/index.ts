import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { executeCommand } from "./cli/commands";
import { buildMainContext } from "./context/builder";
import type { LoadedRules } from "./context/rules";
import { runContaminationCheck } from "./debug/check";
import type { Usage } from "./model/port";
import { openStore, type TopicRow } from "./store/db";
import { estimateTokens } from "./util/tokens";
import { endsWithQuestion, normalizeText } from "./util/text";
import { formatStatusLine, printTopicSwitch } from "./cli/status";
import { parseTopicTodos, type TopicTodoItem } from "./topics/topics";
import { runAgentLoop } from "./agent/loop";
import {
  isToolErrorSearchTrigger,
  shellErrorLine,
  shouldTriggerWebGrounding,
} from "./tools/web";
import {
  createAppContext,
  isAbortError,
  normalizeForcedTitle,
  truncateForStorage,
  type AppContext,
} from "./app/context";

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

async function runCli(ctx: AppContext): Promise<void> {
  const {
    config,
    dataDirAbs,
    logger,
    store,
    mainSelection,
    auxModel,
    similarity,
    memoryService,
    webClient,
    topicService,
    router,
    taskService,
    toolRegistry,
    state,
  } = ctx;

  const rl = createInterface({
    input: stdin,
    output: stdout,
    terminal: true,
  });
  ctx.prompt = (text) => rl.question(text);

  process.stdout.write(
    [
      `Infinity Agent M0`,
      `model(main)=${state.currentMainModel}`,
      `model(aux)=${state.auxModel}`,
      `similarity=${similarity.name}`,
      `routing=${config.router.mode}`,
      `search-proxy=${config.search.proxyURL ?? "off"}${ctx.searchProxySource === "system" ? " (system)" : ""}`,
      `session=${ctx.getCurrentSession().id} (${ctx.getCurrentSession().title})`,
      `cwd=${ctx.getCurrentSession().cwd}`,
      `data=${dataDirAbs}`,
      "Type /help for commands.",
      "",
    ].join("\n"),
  );
  if (!ctx.getModel().available) {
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
      getSession: () => ctx.getCurrentSession(),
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
          session_id: ctx.getCurrentSession().id,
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
          sessionId: ctx.getCurrentSession().id,
          currentTopic: state.currentTopic,
        }),
      memoryList: (query) => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        return formatMemoryList(memoryService.listFacts(state.currentTopic.id, ctx.getCurrentSession().cwd, query));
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
      listModelOptions: (filter) => ctx.listModelOptions(filter),
      refreshModelCatalog: () => ctx.refreshCatalog(true),
      listKnownProviders: () =>
        ctx.providerIdsSorted().map((id) => {
          const status = ctx.providerKeyStatus(id);
          return {
            id,
            keyStatus: status.status,
          };
        }),
      loginProvider: (providerId) => ctx.loginProvider(providerId),
      logoutProvider: (providerId) => ctx.logoutProvider(providerId),
      listKeys: () => ctx.listKeys(),
      switchMainModel: (specifier) => ctx.switchMainModel(specifier),
      memoryReindex: async () => {
        await memoryService.reindexVectors();
        return "Memory vector reindex queued.";
      },
      taskCreate: (prompt) => {
        if (!state.currentTopic) {
          return "No active topic.";
        }
        const id = taskService.createTask(ctx.getCurrentSession().id, state.currentTopic.id, prompt);
        return `Queued task #${id}.`;
      },
      taskList: () => {
        return formatTaskList(taskService.listTasks(ctx.getCurrentSession().id));
      },
      taskShow: (id) => {
        const task = taskService.getTask(id, ctx.getCurrentSession().id);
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
      taskCancel: (id) => taskService.cancelTask(id, ctx.getCurrentSession().id),
      kbHandle: async (args) => {
        const kbService = ctx.getKbService();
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
      showRules: () => formatRulesSummary(ctx.getLoadedRules()),
      reloadRules: async () => {
        await ctx.reloadRules();
        return `rules reloaded\n${formatRulesSummary(ctx.getLoadedRules())}`;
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
            const marker = item.id === ctx.getCurrentSession().id ? "*" : " ";
            return `${marker} ${index + 1}) ${item.id} | ${item.title} | ${item.cwd}`;
          })
          .join("\n");
      },
      sessionNew: async (pathInput, title) => {
        const nextCwd = resolve(ctx.getCurrentSession().cwd, pathInput);
        const created = store.createSession(nextCwd, title);
        await ctx.switchSession(created);
        return `session ${created.id} (${created.title})`;
      },
      sessionSwitch: async (selector) => {
        const sessions = store.listSessions();
        let target: (typeof sessions)[number] | null = null;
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
        await ctx.switchSession(target);
        return `switched to session ${target.id} (${target.title})`;
      },
      sessionRename: async (title) => {
        store.renameSession(ctx.getCurrentSession().id, title);
        const refreshed = store.getSession(ctx.getCurrentSession().id);
        if (refreshed) {
          ctx.setCurrentSession(refreshed);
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
          const absolute = resolve(ctx.getCurrentSession().cwd, path);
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
      if (!ctx.getModel().available) {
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
          sessionId: ctx.getCurrentSession().id,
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
        topic = topicService.createTopic(ctx.getCurrentSession().id, input, forcedTitle);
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
        sessionId: ctx.getCurrentSession().id,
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
          sessionId: ctx.getCurrentSession().id,
          sessionCwd: ctx.getCurrentSession().cwd,
          topic,
          userMessage: input,
          previousUserMessage: previousUser?.content ?? null,
          excludeChunkIds: excludedChunkIds,
        }),
        Promise.resolve(ctx.getKbService().buildInjection({ topicId: topic.id, query: input })),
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
        sessionId: ctx.getCurrentSession().id,
        topic,
        userMessage: turnUserMessage,
        config: config.context,
        tools: toolRegistry.getSchemas(),
        cwd: ctx.getCurrentSession().cwd,
        os: process.platform,
        now: new Date(),
        coreMemoryPrefix: state.coreMemoryPrefix,
        rulesBlock: ctx.getLoadedRules().block,
        webResultsBlock: webPreRetrieve.block,
        injectedMemoryBlock: [kbInjection.block, memoryInjection.injectedBlock]
          .filter((block) => block.trim().length > 0)
          .join("\n\n"),
        confirmedDecisionsBlock: memoryInjection.confirmedBlock,
        pendingVerificationsBlock: taskService.buildPendingVerificationBlock(ctx.getCurrentSession().id),
        topicTodos,
        todoTokenBudget: 600,
        persona: config.persona,
        language: config.language,
        modelId: state.currentMainModel,
      });
      state.lastContextComposition = context.composition;

      await logger.log("route_decision", {
        session_id: ctx.getCurrentSession().id,
        decision_id: decisionId,
        topic_id: topic.id,
        action,
        method,
        reason: routeReason,
        candidates,
      });
      await logger.log("context_composition", {
        session_id: ctx.getCurrentSession().id,
        topic_id: topic.id,
        composition: context.composition,
        token_estimate: context.tokenEstimate,
      });
      await logger.log("memory_injection", {
        session_id: ctx.getCurrentSession().id,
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
          session_id: ctx.getCurrentSession().id,
          topic_id: topic.id,
          count: kbInjection.count,
          token_estimate: kbInjection.tokenEstimate,
        });
      }
      if (webPreRetrieve.resultCount > 0 || webPreRetrieve.timedOut) {
        await logger.log("web_injection", {
          session_id: ctx.getCurrentSession().id,
          topic_id: topic.id,
          result_count: webPreRetrieve.resultCount,
          timed_out: webPreRetrieve.timedOut,
        });
      }

      const userMessageId = store.addMessage({
        sessionId: ctx.getCurrentSession().id,
        topicId: topic.id,
        role: "user",
        content: input,
        tokenEstimate: estimateTokens(input),
      });
      store.attachMessageToRouteDecision(decisionId, userMessageId);
      const userRememberIntent = memoryService.hasRememberPhrase(input);
      toolRegistry.setTurnContext({
        sessionId: ctx.getCurrentSession().id,
        topicId: topic.id,
        userMessageId,
        sessionCwd: ctx.getCurrentSession().cwd,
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
          model: ctx.getModel(),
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
              session_id: ctx.getCurrentSession().id,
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
              sessionId: ctx.getCurrentSession().id,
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
            session_id: ctx.getCurrentSession().id,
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
          sessionId: ctx.getCurrentSession().id,
          topicId: topic.id,
          role: "assistant",
          content: answer,
          reasoning: reasoning || null,
          tokenEstimate: estimateTokens(answer),
        });
      }
      if (answer.trim()) {
        memoryService.insertExchangeChunk({
          sessionId: ctx.getCurrentSession().id,
          topicId: topic.id,
          userMessageId,
          assistantMessageId,
          userText: input,
          assistantText: answer,
          cwd: ctx.getCurrentSession().cwd,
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
        sessionTitle: ctx.getCurrentSession().title,
        sessionCwd: ctx.getCurrentSession().cwd,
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
        session_id: ctx.getCurrentSession().id,
        topic_id: topic.id,
        usage,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(`[error] ${message}\n`);
      await logger.log("error", {
        session_id: ctx.getCurrentSession().id,
        stage: "turn",
        message,
      });
    }
  }

  ctx.shutdown();
  rl.close();
  process.stdout.write("Bye.\n");
}

async function main(): Promise<void> {
  const ctx = await createAppContext(resolve(process.cwd()));
  await runCli(ctx);
}

void main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
