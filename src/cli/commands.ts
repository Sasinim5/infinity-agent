import type { ContextCompositionEntry } from "../context/builder";
import type { RouterConfig } from "../config";
import type { AgentStore, SessionRow, TopicRow } from "../store/db";

export interface CommandRuntimeState {
  currentTopic: TopicRow | null;
  pendingForcedNewTitle: string | null;
  lastContextComposition: ContextCompositionEntry[];
}

export interface ModelOption {
  provider: string;
  model: string;
  displayName?: string;
  current: boolean;
  keyStatus: "ok" | "missing" | "none";
  local?: boolean;
  contextWindow?: number;
}

export interface ModelOptionList {
  options: ModelOption[];
  hiddenCount: number;
}

export interface CommandContext {
  store: AgentStore;
  getSession: () => SessionRow;
  state: CommandRuntimeState;
  setCurrentTopic: (topic: TopicRow) => void;
  setPendingForcedNewTitle: (value: string | null) => void;
  refreshTopic?: (topicId: string) => Promise<void>;
  logEvent: (event: string, payload: Record<string, unknown>) => Promise<void>;
  contaminationCheck: () => Promise<string>;
  routingMode: RouterConfig["mode"];
  memoryList: (query?: string) => string;
  memoryForget: (id: number) => string;
  memoryConfirm: (id: number) => string;
  decide: (id?: number) => string;
  debugMemory: () => string;
  getModelStatus: () => { main: string; aux: string };
  switchMainModel: (specifier: string) => string;
  prompt: (text: string) => Promise<string>;
  listModelOptions: (filter?: string) => ModelOptionList;
  refreshModelCatalog: () => Promise<string>;
  listKnownProviders: () => Array<{ id: string; keyStatus: "env" | "saved" | "none" | "local" }>;
  loginProvider: (providerId: string) => Promise<string>;
  logoutProvider: (providerId: string) => Promise<string>;
  listKeys: () => string;
  memoryReindex: () => Promise<string>;
  taskCreate: (prompt: string) => string;
  taskList: () => string;
  taskShow: (id: number) => string;
  taskCancel: (id: number) => string;
  kbHandle: (args: string[]) => Promise<string>;
  undoLastTurn: () => Promise<string>;
  showRules: () => string;
  reloadRules: () => Promise<string>;
  showTodo: () => string;
  compactNow: () => Promise<string>;
  sessionList: () => string;
  sessionNew: (pathInput: string, title?: string) => Promise<string>;
  sessionSwitch: (selector: string) => Promise<string>;
  sessionRename: (title: string) => Promise<string>;
}

export interface CommandResult {
  handled: boolean;
  shouldExit?: boolean;
}

function printHelp(): void {
  process.stdout.write(
    [
      "Commands:",
      "/help",
      "/topics",
      "/topic <id-prefix|title-substring>",
      "/wrong <id-prefix|title-substring|new>",
      "/new [title]",
      "/rename <title>",
      "/rules",
      "/rules reload",
      "/todo",
      "/compact",
      "/session",
      "/session list",
      "/session new <path> [title]",
      "/session switch <n|id-prefix>",
      "/session rename <title>",
      "/debug route",
      "/debug context",
      "/debug check",
      "/debug memory",
      "/memory [query]",
      "/memory forget <id>",
      "/memory confirm <id>",
      "/memory reindex",
      "/kb",
      "/kb domain add <name> <seed-url-or-host>...",
      "/kb ingest <path> [domain]",
      "/kb add <url> [domain]",
      "/kb outline <domain> <url>",
      "/kb pin <id>",
      "/kb forget <id>",
      "/kb status <id> ok|needs_review",
      "/task <prompt>",
      "/task show <id>",
      "/task cancel <id>",
      "/tasks",
      "/undo",
      "/model [filter|provider/model]",
      "/model refresh",
      "/login [provider]",
      "/logout <provider>",
      "/keys",
      "/decide [id]",
      "/stats",
      "/exit",
      "",
    ].join("\n"),
  );
}

function formatTopics(
  topics: ReturnType<AgentStore["listTopics"]>,
  currentTopicId: string | null,
): string {
  if (topics.length === 0) {
    return "No topics yet.";
  }
  return topics
    .map((t) => {
      const marker = t.id === currentTopicId ? "*" : " ";
      const short = t.id.slice(0, 8);
      return `${marker} ${short} | ${t.title} | ${t.last_active_at} | ${t.message_count} msg`;
    })
    .join("\n");
}

function formatRouteDecision(decision: ReturnType<AgentStore["getLastRouteDecision"]>): string {
  if (!decision) {
    return "No route decisions yet.";
  }
  let candidates = "[]";
  try {
    candidates = JSON.stringify(JSON.parse(decision.candidates_json), null, 2);
  } catch {
    candidates = decision.candidates_json;
  }
  return [
    `id: ${decision.id}`,
    `time: ${decision.created_at}`,
    `method: ${decision.method}`,
    `action: ${decision.action}`,
    `chosen_topic_id: ${decision.chosen_topic_id ?? "null"}`,
    `corrected_to_topic_id: ${decision.corrected_to_topic_id ?? "null"}`,
    `candidates: ${candidates}`,
  ].join("\n");
}

function formatModelOptions(options: ModelOption[]): string {
  const formatContextWindow = (value: number | undefined): string => {
    if (!value || value <= 0) {
      return "?";
    }
    const thousands = Math.round(value / 1000);
    return `${thousands}k`;
  };
  return options
    .map((item, index) => {
      const current = item.current ? "  [current]" : "";
      const local = item.local ? "  [local]" : "";
      const display =
        item.displayName && item.displayName !== item.model
          ? ` (${item.displayName})`
          : "";
      return `  ${index + 1}) ${item.provider}/${item.model}${display}${current}  [key: ${item.keyStatus}]  [ctx: ${formatContextWindow(item.contextWindow)}]${local}`;
    })
    .join("\n");
}

export async function executeCommand(
  input: string,
  ctx: CommandContext,
): Promise<CommandResult> {
  if (!input.startsWith("/")) {
    return { handled: false };
  }
  const [cmd, ...rest] = input.trim().split(/\s+/);
  const argText = rest.join(" ").trim();

  if (cmd === "/help") {
    printHelp();
    return { handled: true };
  }
  if (cmd === "/exit") {
    return { handled: true, shouldExit: true };
  }
  if (cmd === "/topics") {
    const topics = ctx.store.listTopics(ctx.getSession().id);
    process.stdout.write(`${formatTopics(topics, ctx.state.currentTopic?.id ?? null)}\n`);
    return { handled: true };
  }
  if (cmd === "/topic") {
    if (!argText) {
      process.stdout.write("Usage: /topic <id-prefix|title-substring>\n");
      return { handled: true };
    }
    const target = ctx.store.findTopic(ctx.getSession().id, argText);
    if (!target) {
      process.stdout.write("No matching topic.\n");
      return { handled: true };
    }
    ctx.setCurrentTopic(target);
    process.stdout.write(`Switched to topic: ${target.title} (${target.id})\n`);
    return { handled: true };
  }
  if (cmd === "/wrong") {
    if (ctx.routingMode === "off") {
      process.stdout.write("routing is off\n");
      return { handled: true };
    }
    if (!argText) {
      process.stdout.write("Usage: /wrong <id-prefix|title-substring|new>\n");
      return { handled: true };
    }
    const decision = ctx.store.getLastRouteDecision(ctx.getSession().id);
    if (!decision) {
      process.stdout.write("No route decisions yet.\n");
      return { handled: true };
    }

    const useNewTopic = argText.toLowerCase() === "new";
    let target: TopicRow | null = null;
    let correctedTo = "__new__";
    if (!useNewTopic) {
      target = ctx.store.findTopic(ctx.getSession().id, argText);
      if (!target) {
        process.stdout.write("No matching topic.\n");
        return { handled: true };
      }
      correctedTo = target.id;
    }

    ctx.store.markRouteCorrection(decision.id, correctedTo);
    await ctx.logEvent("route_correction", {
      decision_id: decision.id,
      corrected_to_topic_id: correctedTo,
      source: "/wrong",
    });

    if (useNewTopic) {
      ctx.setPendingForcedNewTitle("");
      process.stdout.write("Marked last routing as wrong; next user message will force-create a new topic.\n");
      return { handled: true };
    }
    if (!target) {
      process.stdout.write("No matching topic.\n");
      return { handled: true };
    }

    const sourceUser =
      typeof decision.message_id === "number"
        ? ctx.store.getMessage(decision.message_id)
        : null;
    const sourceTopicId = sourceUser?.topic_id ?? null;
    const messageIdsToMove: number[] = [];
    if (sourceUser) {
      messageIdsToMove.push(sourceUser.id);
      const next = ctx.store.getNextMessageInTopic(sourceUser.topic_id, sourceUser.id);
      if (next && next.role === "assistant") {
        messageIdsToMove.push(next.id);
      }
    }
    if (messageIdsToMove.length > 0) {
      ctx.store.moveMessagesToTopic(messageIdsToMove, target.id);
    }

    if (ctx.refreshTopic) {
      if (sourceTopicId && sourceTopicId !== target.id) {
        await ctx.refreshTopic(sourceTopicId);
      }
      await ctx.refreshTopic(target.id);
    }

    const refreshedTarget = ctx.store.getTopic(target.id);
    if (refreshedTarget) {
      ctx.setCurrentTopic(refreshedTarget);
    } else {
      ctx.setCurrentTopic(target);
    }
    process.stdout.write(`Marked last routing as wrong and switched to topic: ${target.title} (${target.id})\n`);
    return { handled: true };
  }
  if (cmd === "/new") {
    ctx.setPendingForcedNewTitle(argText || "");
    process.stdout.write("Next user message will force-create a new topic.\n");
    return { handled: true };
  }
  if (cmd === "/rename") {
    if (!ctx.state.currentTopic) {
      process.stdout.write("No active topic.\n");
      return { handled: true };
    }
    if (!argText) {
      process.stdout.write("Usage: /rename <title>\n");
      return { handled: true };
    }
    ctx.store.renameTopicByUser(ctx.state.currentTopic.id, argText);
    const refreshed = ctx.store.getTopic(ctx.state.currentTopic.id);
    if (refreshed) {
      ctx.setCurrentTopic(refreshed);
    }
    process.stdout.write(`Renamed topic to: ${argText}\n`);
    return { handled: true };
  }
  if (cmd === "/rules") {
    if (rest[0]?.toLowerCase() === "reload") {
      process.stdout.write(`${await ctx.reloadRules()}\n`);
      return { handled: true };
    }
    process.stdout.write(`${ctx.showRules()}\n`);
    return { handled: true };
  }
  if (cmd === "/todo") {
    process.stdout.write(`${ctx.showTodo()}\n`);
    return { handled: true };
  }
  if (cmd === "/compact") {
    process.stdout.write(`${await ctx.compactNow()}\n`);
    return { handled: true };
  }
  if (cmd === "/session") {
    const sub = rest[0]?.toLowerCase();
    if (!sub) {
      const current = ctx.getSession();
      process.stdout.write(`current: ${current.id} | ${current.title} | ${current.cwd}\n`);
      return { handled: true };
    }
    if (sub === "list") {
      process.stdout.write(`${ctx.sessionList()}\n`);
      return { handled: true };
    }
    if (sub === "new") {
      const pathInput = rest[1];
      if (!pathInput) {
        process.stdout.write("Usage: /session new <path> [title]\n");
        return { handled: true };
      }
      const title = rest.slice(2).join(" ").trim() || undefined;
      process.stdout.write(`${await ctx.sessionNew(pathInput, title)}\n`);
      return { handled: true };
    }
    if (sub === "switch") {
      const selector = rest[1] ?? "";
      if (!selector) {
        process.stdout.write("Usage: /session switch <n|id-prefix>\n");
        return { handled: true };
      }
      process.stdout.write(`${await ctx.sessionSwitch(selector)}\n`);
      return { handled: true };
    }
    if (sub === "rename") {
      const title = rest.slice(1).join(" ").trim();
      if (!title) {
        process.stdout.write("Usage: /session rename <title>\n");
        return { handled: true };
      }
      process.stdout.write(`${await ctx.sessionRename(title)}\n`);
      return { handled: true };
    }
    process.stdout.write("Usage: /session | /session list | /session new <path> [title] | /session switch <n|id-prefix> | /session rename <title>\n");
    return { handled: true };
  }
  if (cmd === "/debug") {
    const sub = rest[0];
    if (sub === "route") {
      if (ctx.routingMode === "off") {
        process.stdout.write("routing is off\n");
        return { handled: true };
      }
      process.stdout.write(`${formatRouteDecision(ctx.store.getLastRouteDecision(ctx.getSession().id))}\n`);
      return { handled: true };
    }
    if (sub === "context") {
      if (ctx.state.lastContextComposition.length === 0) {
        process.stdout.write("No context composition recorded yet.\n");
      } else {
        process.stdout.write(`${JSON.stringify(ctx.state.lastContextComposition, null, 2)}\n`);
      }
      return { handled: true };
    }
    if (sub === "check") {
      const result = await ctx.contaminationCheck();
      process.stdout.write(`${result}\n`);
      await ctx.logEvent("debug_check", {
        topic_id: ctx.state.currentTopic?.id ?? null,
        output: result,
      });
      return { handled: true };
    }
    if (sub === "memory") {
      process.stdout.write(`${ctx.debugMemory()}\n`);
      return { handled: true };
    }
    process.stdout.write("Usage: /debug route|context|check|memory\n");
    return { handled: true };
  }
  if (cmd === "/memory") {
    const sub = rest[0]?.toLowerCase();
    if (sub === "forget") {
      const id = Number.parseInt(rest[1] ?? "", 10);
      if (!Number.isFinite(id)) {
        process.stdout.write("Usage: /memory forget <id>\n");
        return { handled: true };
      }
      process.stdout.write(`${ctx.memoryForget(id)}\n`);
      return { handled: true };
    }
    if (sub === "confirm") {
      const id = Number.parseInt(rest[1] ?? "", 10);
      if (!Number.isFinite(id)) {
        process.stdout.write("Usage: /memory confirm <id>\n");
        return { handled: true };
      }
      process.stdout.write(`${ctx.memoryConfirm(id)}\n`);
      return { handled: true };
    }
    if (sub === "reindex") {
      process.stdout.write(`${await ctx.memoryReindex()}\n`);
      return { handled: true };
    }
    const query = argText;
    process.stdout.write(`${ctx.memoryList(query || undefined)}\n`);
    return { handled: true };
  }
  if (cmd === "/model") {
    if (argText.toLowerCase() === "refresh") {
      process.stdout.write(`${await ctx.refreshModelCatalog()}\n`);
      return { handled: true };
    }
    if (!argText || !argText.includes("/")) {
      const current = ctx.getModelStatus();
      if (!argText) {
        process.stdout.write(`main: ${current.main}\naux: ${current.aux}\n`);
      }
      const { options, hiddenCount } = ctx.listModelOptions(argText || undefined);
      if (options.length === 0) {
        process.stdout.write("No matching models.\n");
        return { handled: true };
      }
      const overflow = hiddenCount > 0 ? `\n(${hiddenCount} more, refine filter)` : "";
      process.stdout.write(`${formatModelOptions(options)}${overflow}\n`);
      const answer = (await ctx.prompt("Select number (Enter to cancel): ")).trim();
      if (!answer) {
        process.stdout.write("cancelled\n");
        return { handled: true };
      }
      if (!/^\d+$/.test(answer)) {
        process.stdout.write("invalid selection\n");
        return { handled: true };
      }
      const selectedIndex = Number.parseInt(answer, 10);
      if (selectedIndex < 1 || selectedIndex > options.length) {
        process.stdout.write("invalid selection\n");
        return { handled: true };
      }
      const selected = options[selectedIndex - 1];
      process.stdout.write(
        `${ctx.switchMainModel(`${selected.provider}/${selected.model}`)}\n`,
      );
      return { handled: true };
    }
    process.stdout.write(`${ctx.switchMainModel(argText)}\n`);
    return { handled: true };
  }
  if (cmd === "/login") {
    let providerId = argText;
    if (!providerId) {
      const providers = ctx.listKnownProviders();
      if (providers.length === 0) {
        process.stdout.write("No providers available.\n");
        return { handled: true };
      }
      const lines = providers.map((provider, index) => {
        return `  ${index + 1}) ${provider.id} [${provider.keyStatus}]`;
      });
      process.stdout.write(`${lines.join("\n")}\n`);
      const answer = (await ctx.prompt("Select provider number (Enter to cancel): ")).trim();
      if (!answer) {
        process.stdout.write("cancelled\n");
        return { handled: true };
      }
      if (!/^\d+$/.test(answer)) {
        process.stdout.write("invalid selection\n");
        return { handled: true };
      }
      const selectedIndex = Number.parseInt(answer, 10);
      if (selectedIndex < 1 || selectedIndex > providers.length) {
        process.stdout.write("invalid selection\n");
        return { handled: true };
      }
      providerId = providers[selectedIndex - 1].id;
    }
    process.stdout.write(`${await ctx.loginProvider(providerId)}\n`);
    return { handled: true };
  }
  if (cmd === "/logout") {
    if (!argText) {
      process.stdout.write("Usage: /logout <provider>\n");
      return { handled: true };
    }
    process.stdout.write(`${await ctx.logoutProvider(argText)}\n`);
    return { handled: true };
  }
  if (cmd === "/keys") {
    process.stdout.write(`${ctx.listKeys()}\n`);
    return { handled: true };
  }
  if (cmd === "/kb") {
    process.stdout.write(`${await ctx.kbHandle(rest)}\n`);
    return { handled: true };
  }
  if (cmd === "/task") {
    const sub = rest[0]?.toLowerCase();
    if (sub === "show") {
      const id = Number.parseInt(rest[1] ?? "", 10);
      if (!Number.isFinite(id)) {
        process.stdout.write("Usage: /task show <id>\n");
        return { handled: true };
      }
      process.stdout.write(`${ctx.taskShow(id)}\n`);
      return { handled: true };
    }
    if (sub === "cancel") {
      const id = Number.parseInt(rest[1] ?? "", 10);
      if (!Number.isFinite(id)) {
        process.stdout.write("Usage: /task cancel <id>\n");
        return { handled: true };
      }
      process.stdout.write(`${ctx.taskCancel(id)}\n`);
      return { handled: true };
    }
    if (!argText) {
      process.stdout.write("Usage: /task <prompt>\n");
      return { handled: true };
    }
    process.stdout.write(`${ctx.taskCreate(argText)}\n`);
    return { handled: true };
  }
  if (cmd === "/tasks") {
    process.stdout.write(`${ctx.taskList()}\n`);
    return { handled: true };
  }
  if (cmd === "/undo") {
    process.stdout.write(`${await ctx.undoLastTurn()}\n`);
    return { handled: true };
  }
  if (cmd === "/decide") {
    const id = argText ? Number.parseInt(argText, 10) : undefined;
    if (argText && !Number.isFinite(id)) {
      process.stdout.write("Usage: /decide [id]\n");
      return { handled: true };
    }
    process.stdout.write(`${ctx.decide(id)}\n`);
    return { handled: true };
  }
  if (cmd === "/stats") {
    if (ctx.routingMode === "off") {
      process.stdout.write("routing is off\n");
      return { handled: true };
    }
    const stats = ctx.store.getRoutingStats(ctx.getSession().id);
    const acc = stats.total > 0 ? 1 - stats.corrected / stats.total : 1;
    const accNonRule =
      stats.totalNonRule > 0
        ? 1 - stats.correctedNonRule / stats.totalNonRule
        : 1;
    process.stdout.write(
      [
        `all decisions: ${stats.total}, /wrong corrections: ${stats.corrected}, accuracy (1 - corrections/decisions): ${(acc * 100).toFixed(2)}%`,
        `non-rule decisions: ${stats.totalNonRule}, /wrong corrections: ${stats.correctedNonRule}, accuracy (1 - corrections/decisions): ${(accNonRule * 100).toFixed(2)}%`,
      ].join("\n") + "\n",
    );
    return { handled: true };
  }
  process.stdout.write("Unknown command. Use /help.\n");
  return { handled: true };
}
