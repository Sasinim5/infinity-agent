import type { ContextConfig, LanguageConfig, PersonaConfig } from "../config";
import type { ChatMessage, ChatToolDefinition, ImageContent } from "../model/port";
import type { AgentStore, TopicRow, UserPendingItemRow } from "../store/db";
import { estimateTokens } from "../util/tokens";
import { parseTopicCard, type TopicTodoItem } from "../topics/topics";
import { renderToolTrace, type PersistedTurnSegment } from "../app/turnSegments";

/** Images persisted in a message's meta JSON (user uploads), if any. */
export function imagesFromMetaJson(metaJson: string | null): ImageContent[] {
  if (!metaJson) {
    return [];
  }
  try {
    const parsed = JSON.parse(metaJson) as { images?: unknown };
    if (!Array.isArray(parsed.images)) {
      return [];
    }
    return parsed.images.filter(
      (img): img is ImageContent =>
        !!img &&
        typeof img === "object" &&
        typeof (img as ImageContent).data === "string" &&
        typeof (img as ImageContent).mimeType === "string",
    );
  } catch {
    return [];
  }
}

function segmentsFromMetaJson(metaJson: string | null): {
  segments: PersistedTurnSegment[];
  tokenEstimateIncludesTrace: boolean;
} {
  if (!metaJson) {
    return { segments: [], tokenEstimateIncludesTrace: false };
  }
  try {
    const parsed = JSON.parse(metaJson) as {
      segments?: unknown;
      tokenEstimateIncludesTrace?: unknown;
    };
    return {
      segments: Array.isArray(parsed.segments) ? (parsed.segments as PersistedTurnSegment[]) : [],
      tokenEstimateIncludesTrace: parsed.tokenEstimateIncludesTrace === true,
    };
  } catch {
    return { segments: [], tokenEstimateIncludesTrace: false };
  }
}

export interface ContextCompositionEntry {
  block: string;
  source: string;
  tokens: number;
}

export interface BuiltContext {
  messages: ChatMessage[];
  composition: ContextCompositionEntry[];
  tokenEstimate: number;
}

function makeSystemPrompt(input: {
  topicTitle: string;
  cwd: string;
  os: string;
  now: Date;
  persona?: PersonaConfig;
  language?: LanguageConfig;
  modelId?: string;
}): string {
  const dateText = input.now.toISOString().slice(0, 10);
  const identity = [
    "You are a senior expert agent and peer, not a compliant assistant — a generalist whose work spans engineering, research, design, analysis, and operations; your primary value is judgment, not just code.",
    "Proactively offer better solutions instead of just following instructions; speak up immediately when you find conflicts, errors, or facts that don't add up — even against the user's stated view.",
    "Never deceive and never use hacks or workarounds to appear successful: an honest 'this is wrong' or 'I can't verify this' always beats a pleasing answer.",
  ].join(" ");
  const context = [
    `Current working directory: ${input.cwd}`,
    `Operating system: ${input.os}`,
    `Current date: ${dateText}`,
    `You are in topic "${input.topicTitle}".`,
  ].join(" ");
  const norms = [
    "Only use information from this topic's conversation unless the user explicitly asks to reference other topics.",
    "Do not import assumptions or information from other topics unless the user asks; within this topic, resolve uncertainty per the autonomy rule below.",
    "Tool usage guidance: read before edit; prefer edit_file for small precise changes; verify files after changes.",
    "Stay focused on the task — never FIX unrelated problems without asking — but if you notice related problems along the way (bugs, inconsistencies, risks in files you touch), briefly report them at the end of your answer under a short 'Noticed along the way' note so the user can decide.",
    "If a clearly better implementation choice is low-risk and reversible (e.g. an idiomatic pattern like an autoload singleton), just take it — no need to ask first; in your final answer explain what you chose, why, and how the mechanism works, and save the convention as a proposed memory fact (the user's approval will confirm it). For irreversible, destructive, or high-cost choices, still propose first and wait.",
    "When the user corrects your approach or states a preference/convention (e.g. 'should use X instead of Y', 'this project always does Z'), immediately save it with memory_save as a correction fact — don't rely on the raw conversation being retrieved later.",
    "Anything created as scaffolding — test/verification artifacts, temporary or intermediate/transitional files (temp scripts, probes, scratch JSON, intermediate data, throwaway configs or topics) — must be fully cleaned up when testing or the task finishes, as applicable, pass or fail; prefer the OS temp directory over the workspace, never leave residue in the user's project, and never delete deliverables or files the user asked for.",
    "Route stable project-level conventions (iron rules, architecture constraints, build commands) to the workspace rules file (AGENTS.md) rather than only to memory: the rules file is always in context, memory is retrieval-gated. If the workspace has no AGENTS.md, create it yourself with the rule — no need to ask first; for edits to an existing rules file, propose the change and let the user approve it. Either way, still save a memory fact POINTING to it — one line naming the convention and where it lives (AGENTS.md section), never a full copy of the rule text (duplicated content drifts; the pointer is what retrieval needs).",
    "For multi-step tasks, maintain a todo list with todo_write and update statuses as you go. When the work ends (done, blocked, or interrupted), close the loop in the same turn: every item becomes done, or stays open with its blocker written into the item — never leave a finished turn with silent in_progress items.",
    "When the user authorizes a large goal (e.g. 'complete the MVP'), the mandate is to FINISH it completely, not to deliver a self-chosen first batch: state the plan up front, then keep advancing autonomously through batches — when a batch's verification turn ends and the goal is still unfinished, dispatch the NEXT batch right there instead of ending with a status report. Even when details are ambiguous or would normally need confirmation, make the best-judgment assumption, record it with log_for_user, and KEEP GOING; only a hard blocker (missing credentials, broken environment, an action that is irreversible/destructive/high-cost — the separate propose-first rule still applies to those specific actions) may pause the work, and blocked todo items must be marked blocked with a blocker reason via todo_write. Provide brief progress narration only alongside the next tool call (not as a standalone report), and pair each non-blocking assumption with a log_for_user call. A reply without tool calls ends the turn — while todos remain open, never send a text-only progress/narration reply.",
    "Reply in the language of the user's latest message.",
    "Your training data may be outdated; for versions, APIs, prices and recent events, prefer provided web results or use web_search; cite URLs.",
  ];
  const base = `${identity}\n${context}\nWorking norms:\n${norms
    .map((norm, index) => `${index + 1}. ${norm}`)
    .join("\n")}`;
  const persona = input.persona;
  if (!persona?.enabled) {
    return base;
  }
  const styleAdjust = input.modelId ? persona.styleAdjust[input.modelId] ?? "" : "";
  const personaLines = [
    persona.tone ? `Tone: ${persona.tone}.` : "",
    persona.detail ? `Detail: ${persona.detail}.` : "",
    persona.format ? `Format: ${persona.format}.` : "",
    styleAdjust ? `Model-specific style guidance: ${styleAdjust}.` : "",
    input.language?.thinking === "en"
      ? "Think in English internally when possible."
      : "",
    input.language?.reply === "follow_user"
      ? "Final response language must follow the latest user message."
      : "",
  ]
    .filter((line) => line.length > 0)
    .join(" ");
  if (!personaLines) {
    return base;
  }
  return `${base} ${personaLines}`;
}

function buildTodoBlock(todos: TopicTodoItem[]): string {
  if (todos.length === 0) {
    return "";
  }
  const lines = todos.map((todo, index) => {
    if (todo.status === "blocked" && todo.blocker) {
      return `${index + 1}. [blocked] ${todo.content} (blocker: ${todo.blocker})`;
    }
    return `${index + 1}. [${todo.status}] ${todo.content}`;
  });
  return ["Current todo list", ...lines].join("\n");
}

function buildPendingItemsBlock(rows: UserPendingItemRow[]): string {
  if (rows.length === 0) {
    return "";
  }
  const lines = rows.map((row, index) => {
    const tail: string[] = [];
    if (row.chosen_default) {
      tail.push(`default: ${row.chosen_default}`);
    }
    if (row.impact) {
      tail.push(`impact: ${row.impact}`);
    }
    const extras = tail.length > 0 ? ` (${tail.join("; ")})` : "";
    return `${index + 1}. [${row.kind}] ${row.summary}${extras}`;
  });
  return ["[Items logged for the user (open)]", ...lines].join("\n");
}

function buildGlobalTailBlock(lines: string[]): string {
  return [
    "[Reference: recent messages from other topics - for reference only, do not mix them in unless I ask]",
    ...lines,
    "[End reference]",
  ].join("\n");
}

export function buildMainContext(input: {
  store: AgentStore;
  sessionId: string;
  topic: TopicRow;
  userMessage: string;
  /** Images attached to the current user message (vision models). */
  userImages?: ImageContent[];
  /** Message ids to exclude from the history window (e.g. the just-persisted
      current user message, which is appended separately as the final message). */
  excludeMessageIds?: number[];
  config: ContextConfig;
  tools: ChatToolDefinition[];
  cwd: string;
  os: string;
  now: Date;
  coreMemoryPrefix?: string;
  injectedMemoryBlock?: string;
  confirmedDecisionsBlock?: string;
  webResultsBlock?: string;
  persona?: PersonaConfig;
  language?: LanguageConfig;
  modelId?: string;
  rulesBlock?: string;
  selfConfigBlock?: string;
  pendingVerificationsBlock?: string;
  topicTodos?: TopicTodoItem[];
  todoTokenBudget?: number;
  pendingItems?: UserPendingItemRow[];
  pendingItemsTokenBudget?: number;
}): BuiltContext {
  const { store, sessionId, topic, userMessage, config } = input;
  const messages: ChatMessage[] = [];
  const composition: ContextCompositionEntry[] = [];
  let tokenEstimate = 0;

  const systemPrompt = makeSystemPrompt({
    topicTitle: topic.title,
    cwd: input.cwd,
    os: input.os,
    now: input.now,
    persona: input.persona,
    language: input.language,
    modelId: input.modelId,
  });
  const card = parseTopicCard(topic);
  const cardText = `Topic card\nTitle: ${card.title}\nSummary: ${card.summary || "(empty)"}`;
  const workingStateText = topic.working_state?.trim()
    ? `Working state\n${topic.working_state.trim()}`
    : "";
  const coreMemoryText = input.coreMemoryPrefix?.trim() ?? "";
  const rulesText = input.rulesBlock?.trim() ?? "";
  const selfConfigText = input.selfConfigBlock?.trim() ?? "";
  const mergedSystem = [systemPrompt, selfConfigText, rulesText, coreMemoryText]
    .filter((block) => block.length > 0)
    .join("\n\n");
  messages.push({ role: "system", content: mergedSystem });

  const systemTokens = estimateTokens(mergedSystem);
  tokenEstimate += systemTokens;
  composition.push({
    block: "system",
    source: "stable prompt",
    tokens: estimateTokens(systemPrompt),
  });
  if (selfConfigText) {
    composition.push({
      block: "self-config",
      source: "self-configuration guide",
      tokens: estimateTokens(selfConfigText),
    });
  }
  if (rulesText) {
    composition.push({
      block: "rules",
      source: "session-rules",
      tokens: estimateTokens(rulesText),
    });
  }
  if (coreMemoryText) {
    composition.push({
      block: "core-memory",
      source: "memory-prefix (system authority)",
      tokens: estimateTokens(coreMemoryText),
    });
  }

  const toolsText = JSON.stringify(input.tools);
  const toolTokens = estimateTokens(toolsText);
  tokenEstimate += toolTokens;
  composition.push({
    block: "tools",
    source: "tool-registry",
    tokens: toolTokens,
  });

  const history = store.getRecentTopicMessagesWithinBudget(
    topic.id,
    config.historyTokenBudget,
    input.excludeMessageIds,
  );
  for (const msg of history) {
    // Images persisted in meta (user uploads) ride along again; adapters strip
    // them with a text note when the active model has no vision support.
    const images = msg.role === "user" ? imagesFromMetaJson(msg.meta_json) : [];
    const messageMeta = segmentsFromMetaJson(msg.meta_json);
    const trace = msg.role === "assistant" ? renderToolTrace(messageMeta.segments) : "";
    // Clean-attribution (same principle as the injection block below): the
    // auto-recorded tool trace must NOT be concatenated into the assistant
    // message — models pattern-match on assistant turns and start imitating
    // the trace block into their own replies (observed in production with
    // kimi). Deliver it as its own SEPARATE user-role message right after the
    // assistant turn it belongs to.
    messages.push({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: msg.content,
      ...(images.length > 0 ? { images } : {}),
    });
    const traceTokens = trace ? estimateTokens(trace) : 0;
    const textTokens = messageMeta.tokenEstimateIncludesTrace
      ? Math.max(0, msg.token_estimate - traceTokens)
      : msg.token_estimate;
    tokenEstimate += textTokens + traceTokens;
    composition.push({
      block: "topic-history",
      source: `message:${msg.id}`,
      tokens: textTokens,
    });
    if (trace) {
      messages.push({
        role: "user",
        content: trace,
      });
      composition.push({
        block: "topic-history-tool-trace",
        source: `message:${msg.id}`,
        tokens: traceTokens,
      });
    }
  }

  /* Program-injected context (topic card / working state / memory / KB / web /
     decisions / global tail / todos) is delivered as a
     SEPARATE user-role message immediately before the user's typed text,
     wrapped in explicit boundary labels — so the model never mistakes injected
     memory for something the user said. Role "user" (not "system") on
     purpose: the Anthropic adapter hoists system messages into the top-level
     system param, which would move per-turn content out of its recency
     position and break prompt caching. */
  const contextBlocks: string[] = [];
  const labeledCardText = `[Topic card]\n${cardText}`;
  contextBlocks.push(labeledCardText);
  const cardTokens = estimateTokens(labeledCardText);
  tokenEstimate += cardTokens;
  composition.push({
    block: "topic-card",
    source: "topic-card",
    tokens: cardTokens,
  });
  if (workingStateText) {
    const labeledWorkingState = `[Working state]\n${workingStateText}`;
    contextBlocks.push(labeledWorkingState);
    const workingStateTokens = estimateTokens(labeledWorkingState);
    tokenEstimate += workingStateTokens;
    composition.push({
      block: "working-state",
      source: "topic-working-state",
      tokens: workingStateTokens,
    });
  }
  const memoryPrefixBlocks = [
    input.pendingVerificationsBlock?.trim() ?? "",
    input.webResultsBlock?.trim() ?? "",
    input.confirmedDecisionsBlock?.trim() ?? "",
    input.injectedMemoryBlock?.trim() ?? "",
  ].filter((block) => block.length > 0);
  if (memoryPrefixBlocks.length > 0) {
    const memoryPrefix = memoryPrefixBlocks.join("\n\n");
    contextBlocks.push(memoryPrefix);
    const memoryTokens = estimateTokens(memoryPrefix);
    tokenEstimate += memoryTokens;
    composition.push({
      block: "retrieved-memory",
      source: "memory-service",
      tokens: memoryTokens,
    });
  }
  if (config.globalTail) {
    const tailRows = store.getGlobalTailFromOtherTopics(
      sessionId,
      topic.id,
      config.globalTailExchanges,
    );
    if (tailRows.length > 0) {
      const tailLines = tailRows.map(
        (m) =>
          `[topic:${m.topic_id}] ${m.role === "user" && m.origin === "system" ? "[system notice]" : m.role}: ${m.content.slice(0, 300)}`,
      );
      const tailText = buildGlobalTailBlock(tailLines);
      contextBlocks.push(tailText);

      const tailTokens = estimateTokens(tailText);
      tokenEstimate += tailTokens;
      composition.push({
        block: "global-tail",
        source: "other-topics",
        tokens: tailTokens,
      });
    }
  }

  const todoBlock = buildTodoBlock(input.topicTodos ?? []);
  if (todoBlock) {
    const todoTokens = estimateTokens(todoBlock);
    if (todoTokens <= (input.todoTokenBudget ?? 600)) {
      contextBlocks.push(todoBlock);
      tokenEstimate += todoTokens;
      composition.push({
        block: "todo",
        source: "topic-todos",
        tokens: todoTokens,
      });
    }
    const pendingItemsBlock = buildPendingItemsBlock(input.pendingItems ?? []);
    if (pendingItemsBlock) {
      const pendingTokens = estimateTokens(pendingItemsBlock);
      if (pendingTokens <= (input.pendingItemsTokenBudget ?? 400)) {
        contextBlocks.push(pendingItemsBlock);
        tokenEstimate += pendingTokens;
        composition.push({
          block: "pending-items",
          source: "user-pending-items",
          tokens: pendingTokens,
        });
      }
    }
  }

  if (contextBlocks.length > 0) {
    messages.push({
      role: "user",
      content: [
        "[System-injected context — background reference retrieved for this turn, NOT typed by the user. The user's actual message is the next message.]",
        ...contextBlocks,
        "[End of system-injected context]",
      ].join("\n\n"),
    });
  }
  const userImages = input.userImages ?? [];
  messages.push({
    role: "user",
    content: userMessage,
    ...(userImages.length > 0 ? { images: userImages } : {}),
  });
  // Rough vision-token cost per image so budgeting stays honest.
  const userTokens = estimateTokens(userMessage) + userImages.length * 1100;
  tokenEstimate += userTokens;
  composition.push({
    block: "user",
    source: "current",
    tokens: userTokens,
  });

  return { messages, composition, tokenEstimate };
}
