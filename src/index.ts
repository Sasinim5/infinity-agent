import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { dirname, resolve } from "node:path";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { executeCommand } from "./cli/commands";
import type { LoadedRules } from "./context/rules";
import { runContaminationCheck } from "./debug/check";
import { printTopicSwitch } from "./cli/status";
import type { TopicTodoItem } from "./topics/topics";
import {
  createAppContext,
  isAbortError,
  type AppContext,
} from "./app/context";
import type { SessionRuntime, TurnEvents } from "./app/session";

function formatMemoryList(rows: Array<{
  id: number;
  type: string;
  status: string;
  scope: string;
  createdAt: string;
  content: string;
  appliesTo: string[];
  successCount: number;
  failCount: number;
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
        `${row.id} | ${row.type} | ${row.status} | ${row.scope} | ${ageText(row.createdAt)} | ${row.content}` +
        (row.type === "convention"
          ? ` | applies_to=${row.appliesTo.join(",")} | ok=${row.successCount} fail=${row.failCount}`
          : ""),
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
    topicService,
    taskService,
  } = ctx;

  const rl = createInterface({
    input: stdin,
    output: stdout,
    terminal: true,
  });
  ctx.prompt = (text) => rl.question(text);

  // CLI hosts exactly one active runtime at a time; /session switch moves the pointer.
  let currentRuntime: SessionRuntime = await ctx.getOrCreateRuntime(ctx.initialSession);

  const turnEvents: TurnEvents = {
    onContent: (text) => {
      process.stdout.write(text);
    },
    onReasoning: (text) => {
      process.stdout.write(text);
    },
    onToolTrace: (text) => {
      process.stdout.write(`\n${text}\n`);
    },
    onRouteDecided: (info) => {
      printTopicSwitch(info.action, info.title);
    },
    onMemoryInjected: () => {
      // CLI surfaces memory injection via the status line only.
    },
    onStatus: (line) => {
      process.stdout.write(`${line}\n`);
    },
    onNotice: (text) => {
      process.stdout.write(text);
    },
    confirm: async (tool, summary) => {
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
  };

  process.stdout.write(
    [
      `Infinity Agent M0`,
      `model(main)=${ctx.currentMainModel}`,
      `model(aux)=${ctx.auxModelName}`,
      `similarity=${similarity.name}`,
      `routing=${config.router.mode}`,
      `search-proxy=${config.search.proxyURL ?? "off"}${ctx.searchProxySource === "system" ? " (system)" : ""}`,
      `session=${currentRuntime.session.id} (${currentRuntime.session.title})`,
      `cwd=${currentRuntime.session.cwd}`,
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
  rl.on("SIGINT", () => {
    if (currentRuntime.abortActiveTurn()) {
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

    const state = currentRuntime.state;
    const cmd = await executeCommand(input, {
      store,
      getSession: () => currentRuntime.session,
      state,
      routingMode: config.router.mode,
      setCurrentTopic: (topic) => {
        currentRuntime.state.currentTopic = topic;
        currentRuntime.state.coreMemoryTopicId = null;
        store.touchTopic(topic.id);
      },
      setPendingForcedNewTitle: (value) => {
        currentRuntime.state.pendingForcedNewTitle = value;
      },
      logEvent: async (event, payload) => {
        await logger.log(event, {
          session_id: currentRuntime.session.id,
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
          sessionId: currentRuntime.session.id,
          currentTopic: currentRuntime.state.currentTopic,
        }),
      memoryList: (query) => {
        if (!currentRuntime.state.currentTopic) {
          return "No active topic.";
        }
        return formatMemoryList(memoryService.listFacts(currentRuntime.state.currentTopic.id, currentRuntime.session.cwd, query));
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
        if (!currentRuntime.state.currentTopic) {
          return "No active topic.";
        }
        const confirmed = memoryService.confirmLatestProposedDecision(currentRuntime.state.currentTopic.id, id);
        return confirmed ? `Confirmed decision #${confirmed}.` : "No proposed decision found.";
      },
      debugMemory: () => {
        if (!currentRuntime.state.lastMemoryDebug) {
          return "No memory injection yet.";
        }
        return JSON.stringify(currentRuntime.state.lastMemoryDebug, null, 2);
      },
      getModelStatus: () => ({
        main: ctx.currentMainModel,
        aux: ctx.auxModelName,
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
        if (!currentRuntime.state.currentTopic) {
          return "No active topic.";
        }
        const id = taskService.createTask(currentRuntime.session.id, currentRuntime.state.currentTopic.id, prompt);
        return `Queued task #${id}.`;
      },
      taskList: () => {
        return formatTaskList(taskService.listTasks(currentRuntime.session.id));
      },
      taskShow: (id) => {
        const task = taskService.getTask(id, currentRuntime.session.id);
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
      taskCancel: (id) => taskService.cancelTask(id, currentRuntime.session.id),
      kbHandle: async (args) => {
        const kbService = currentRuntime.kbService;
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
      showRules: () => formatRulesSummary(currentRuntime.loadedRules),
      reloadRules: async () => {
        await currentRuntime.reloadRules();
        return `rules reloaded\n${formatRulesSummary(currentRuntime.loadedRules)}`;
      },
      showTodo: () => {
        if (!currentRuntime.state.currentTopic) {
          return "No active topic.";
        }
        return formatTodoList(topicService.getTopicTodos(currentRuntime.state.currentTopic.id));
      },
      compactNow: async () => {
        if (!currentRuntime.state.currentTopic) {
          return "No active topic.";
        }
        const result = await topicService.compactNow(currentRuntime.state.currentTopic.id);
        const refreshed = store.getTopic(currentRuntime.state.currentTopic.id);
        if (refreshed) {
          currentRuntime.state.currentTopic = refreshed;
        }
        if (!result.ok) {
          return `compaction skipped: ${result.reason ?? "no-op"}`;
        }
        if (result.factsExtracted > 0) {
          currentRuntime.state.coreMemoryTopicId = null;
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
            const marker = item.id === currentRuntime.session.id ? "*" : " ";
            return `${marker} ${index + 1}) ${item.id} | ${item.title} | ${item.cwd}`;
          })
          .join("\n");
      },
      sessionNew: async (pathInput, title) => {
        const nextCwd = resolve(currentRuntime.session.cwd, pathInput);
        const created = store.createSession(nextCwd, title);
        currentRuntime = await ctx.getOrCreateRuntime(created);
        await currentRuntime.activate();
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
        currentRuntime = await ctx.getOrCreateRuntime(target);
        await currentRuntime.activate();
        return `switched to session ${target.id} (${target.title})`;
      },
      sessionRename: async (title) => {
        store.renameSession(currentRuntime.session.id, title);
        const refreshed = store.getSession(currentRuntime.session.id);
        if (refreshed) {
          currentRuntime.session = refreshed;
        }
        return `renamed session to ${title}`;
      },
      undoLastTurn: async () => {
        if (!currentRuntime.state.currentTopic) {
          return "No active topic.";
        }
        const userMessageId = store.getLastUserMessageId(currentRuntime.state.currentTopic.id);
        if (!userMessageId) {
          return "No user turn found.";
        }
        const snapshots = store.getSnapshotsForTurn(currentRuntime.state.currentTopic.id, userMessageId);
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
          const absolute = resolve(currentRuntime.session.cwd, path);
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

    await currentRuntime.handleUserMessage(input, turnEvents);
  }

  await ctx.shutdown();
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
