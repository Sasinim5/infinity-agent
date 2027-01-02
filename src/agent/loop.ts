import type {
  ChatMessage,
  ChatToolCall,
  ModelPort,
  Usage,
} from "../model/port";
import type { ToolRegistry } from "../tools/registry";
import { performance } from "node:perf_hooks";
import { estimateTokens } from "../util/tokens";
import {
  normalizeConventionPathKey,
  renderConventionNoteLine,
  rankAndSelectConventions,
  type ConventionMatchHit,
} from "../memory/conventions";

const PRUNED_TOOL_RESULT_PLACEHOLDER =
  "[output omitted to save context - re-run the tool if you need it again]";
const PRUNED_TOOL_IMAGE_PLACEHOLDER =
  "[image output omitted to save context - re-run the tool if you need it again]";
const HARD_BUDGET_TOOL_RESULT_NOTICE =
  "\n[... truncated to fit the model context window ...]\n";
const EXPERIENCE_NOTES_MARKER =
  "[Experience notes for this file/tool - auto-injected from memory, not tool output]";
const CONVENTION_NOTES_HEADER_TOKEN_COST = estimateTokens(`${EXPERIENCE_NOTES_MARKER}\n\n`);
export const FINAL_STEP_SYSTEM_PREFIX = "[System] This is your FINAL step:";
const FINAL_STEP_SYSTEM_MESSAGE =
  `${FINAL_STEP_SYSTEM_PREFIX} the step budget is exhausted. Do NOT call any more tools. ` +
  "Write your final answer now, summarizing what you accomplished and what remains unfinished.";

export interface AgentLoopResult {
  finalText: string;
  finalReasoning: string;
  usage?: Usage;
  steps: number;
  toolCalls: number;
  messages: ChatMessage[];
  /** True when the loop stopped because maxSteps was exhausted (no natural final answer). */
  exhausted: boolean;
}

export interface AgentLoopOptions {
  model: ModelPort;
  tools: ToolRegistry;
  baseMessages: ChatMessage[];
  maxSteps: number;
  /** Consecutive-failure streak breaker per tool (per turn; edit_file is
      counted per file, at most one failure per step): at `streakWarn`
      failures a change-strategy notice is appended to the tool result; at
      `streakBlock` further calls to that tool are refused for the rest of the
      turn. Defaults 3 / 5. */
  streakWarn?: number;
  streakBlock?: number;
  pruneContext?: {
    triggerTokens: number;
    targetTokens: number;
    keepRecentToolResults: number;
    hardLimitTokens?: number;
  };
  onContextPruned?: (input: {
    step: number;
    prunedCount: number;
    beforeTokens: number;
    afterTokens: number;
  }) => void;
  onContextBudget?: (input: {
    step: number;
    estimateTokens: number;
    hardLimitTokens: number;
    ok: boolean;
  }) => void;
  onHardLimitDisabled?: () => void;
  /** Fired once per tool per turn when the streak reaches streakBlock — the
      host persists a failure-pattern memory so future turns avoid the loop. */
  onStreakTrip?: (input: {
    toolName: string;
    failures: number;
    lastError: string;
    lastArgs: string;
  }) => void;
  onToolSucceeded?: (input: { toolName: string; args: string }) => void;
  signal?: AbortSignal;
  showReasoning: boolean;
  onContent: (text: string) => void;
  onReasoning: (text: string) => void;
  onToolTrace: (text: string) => void;
  onToolStart?: (input: { callId: string; name: string; argumentsText: string }) => void;
  onModelRequestStart?: (input: { step: number }) => void;
  onModelRequestControl?: (input: { step: number; abort: () => void }) => void;
  onModelFirstDelta?: (input: {
    step: number;
    kind: "content" | "reasoning" | "tool_call";
  }) => void;
  onModelRequestEnd?: (input: {
    step: number;
    totalMs: number;
    timeToFirstTokenMs?: number;
    reasoningMs?: number;
    usage?: Usage;
  }) => void;
  /** Continue the loop when a single model request is aborted by the patrol
      controller (request-level abort), instead of failing the whole run. */
  continueOnRequestAbort?: boolean;
  onToolEvent: (input: {
    step: number;
    callId: string;
    name: string;
    argumentsText: string;
    result: string;
    isError: boolean;
    durationMs: number;
  }) => Promise<void>;
  enrichToolError?: (input: {
    step: number;
    toolName: string;
    result: string;
  }) => Promise<string | null>;
  consumeNotifications?: () => Promise<string>;
  conventions?: {
    cwd: string;
    lookup(input: { toolName: string; paths: string[] }): Array<{
      id: number;
      scope: string;
      status: string;
      content: string;
      appliesTo: string[];
      hits: ConventionMatchHit[];
      successCount: number;
      failCount: number;
    }>;
    onInjected?(ids: number[]): void;
    onOutcome?(ids: number[], ok: boolean): void;
  };
}

function estimateMessageTokens(message: ChatMessage): number {
  let total = 0;
  total += estimateTokens(typeof message.content === "string" ? message.content : String(message.content ?? ""));
  if ("images" in message && Array.isArray(message.images)) {
    total += message.images.length * 1100;
  }
  if ("reasoning_content" in message && typeof message.reasoning_content === "string") {
    total += estimateTokens(message.reasoning_content);
  }
  if ("tool_calls" in message && Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      total += estimateTokens(call.id);
      total += estimateTokens(call.function.name);
      total += estimateTokens(call.function.arguments);
    }
  }
  if ("tool_call_id" in message && typeof message.tool_call_id === "string") {
    total += estimateTokens(message.tool_call_id);
  }
  if ("anthropic_content" in message && Array.isArray(message.anthropic_content)) {
    total += estimateTokens(JSON.stringify(message.anthropic_content));
  }
  return total;
}

function isPrunedToolResult(message: ChatMessage): boolean {
  return message.role === "tool" && message.content === PRUNED_TOOL_RESULT_PLACEHOLDER;
}

/** Tool images follow the whole batch of tool results, so look ahead within
    the batch only (some providers reuse call ids across steps). */
function findToolImageIndex(messages: ChatMessage[], toolIndex: number, toolCallId: string): number {
  for (let i = toolIndex + 1; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role === "assistant") {
      break;
    }
    if (
      message.role === "user" &&
      message.image_tool_call_id === toolCallId &&
      message.images?.length
    ) {
      return i;
    }
  }
  return -1;
}

export function pruneToolResults(
  messages: ChatMessage[],
  opts: {
    triggerTokens: number;
    targetTokens: number;
    keepRecentToolResults: number;
  },
): {
  messages: ChatMessage[];
  prunedCount: number;
  beforeTokens: number;
  afterTokens: number;
} {
  const tokenByIndex = messages.map((message) => estimateMessageTokens(message));
  let totalTokens = 0;
  for (const tokenCount of tokenByIndex) {
    totalTokens += tokenCount;
  }
  const beforeTokens = totalTokens;
  if (beforeTokens <= opts.triggerTokens) {
    return {
      messages,
      prunedCount: 0,
      beforeTokens,
      afterTokens: totalTokens,
    };
  }

  const keepRecent = Math.max(0, Math.floor(opts.keepRecentToolResults));
  const toolIndexes: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "tool") {
      toolIndexes.push(i);
    }
  }
  if (toolIndexes.length <= keepRecent) {
    return {
      messages,
      prunedCount: 0,
      beforeTokens,
      afterTokens: totalTokens,
    };
  }

  const protectedStart = Math.max(0, toolIndexes.length - keepRecent);
  const protectedToolIndexes = new Set<number>(toolIndexes.slice(protectedStart));
  const nextMessages = [...messages];
  let prunedCount = 0;

  for (const index of toolIndexes) {
    if (protectedToolIndexes.has(index)) {
      continue;
    }
    const message = nextMessages[index];
    if (!message || message.role !== "tool" || isPrunedToolResult(message)) {
      continue;
    }

    const nextToolMessage: ChatMessage = {
      ...message,
      content: PRUNED_TOOL_RESULT_PLACEHOLDER,
    };
    nextMessages[index] = nextToolMessage;
    const nextToolTokens = estimateMessageTokens(nextToolMessage);
    totalTokens += nextToolTokens - tokenByIndex[index];
    tokenByIndex[index] = nextToolTokens;
    prunedCount += 1;

    const imageIndex = findToolImageIndex(nextMessages, index, message.tool_call_id);
    if (imageIndex >= 0) {
      const nextImageMessage: ChatMessage = {
        role: "user",
        content: PRUNED_TOOL_IMAGE_PLACEHOLDER,
      };
      nextMessages[imageIndex] = nextImageMessage;
      const nextImageTokens = estimateMessageTokens(nextImageMessage);
      totalTokens += nextImageTokens - tokenByIndex[imageIndex];
      tokenByIndex[imageIndex] = nextImageTokens;
    }

    if (totalTokens <= opts.targetTokens) {
      return {
        messages: nextMessages,
        prunedCount,
        beforeTokens,
        afterTokens: totalTokens,
      };
    }
  }

  return {
    messages: nextMessages,
    prunedCount,
    beforeTokens,
    afterTokens: totalTokens,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("Aborted");
    (error as { name?: string }).name = "AbortError";
    throw error;
  }
}

function isAbortError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const name = typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: unknown }).name ?? "")
    : "";
  const message = error instanceof Error ? error.message : String(error);
  return name === "AbortError" || /aborted/i.test(message);
}

function stringifyToolResult(ok: boolean, output: string): string {
  return ok ? output : `error: ${output}`;
}

const PATH_ARG_KEYS = new Set(["path", "file_path", "filePath", "paths", "files", "target"]);

export function isFileWritingToolCall(name: string): boolean {
  return name === "edit_file" || name === "write_file";
}

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

function parseToolArgs(argumentsText: string): unknown {
  try {
    return JSON.parse(argumentsText);
  } catch {
    return null;
  }
}

function collectPaths(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectPaths(item));
  }
  return [];
}

function extractTouchedPaths(argumentsText: string): string[] {
  const parsed = parseToolArgs(argumentsText);
  if (!parsed || typeof parsed !== "object") {
    return [];
  }
  const out = new Set<string>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (PATH_ARG_KEYS.has(key)) {
        for (const pathValue of collectPaths(nested)) {
          out.add(pathValue);
        }
      }
      visit(nested);
    }
  };
  visit(parsed);
  return [...out];
}

type PendingConventionInjection = {
  factId: number;
  toolCallId: string;
  renderedLine: string;
  pathKeys: Set<string>;
  toolNames: Set<string>;
  active: boolean;
};

export function isNoteDelivered(content: string, line: string): boolean {
  if (!content || !line) {
    return false;
  }
  return content.includes(line);
}

export function shouldSettleConvention(
  record: Pick<PendingConventionInjection, "toolNames" | "pathKeys">,
  input: {
    toolName: string;
    normalizedToolName: string;
    touchedPathKeys: Set<string>;
    executed: boolean;
  },
): boolean {
  if (!input.executed) {
    return false;
  }
  if (record.toolNames.has(input.normalizedToolName)) {
    return true;
  }
  if (!isFileWritingToolCall(input.toolName)) {
    return false;
  }
  return [...record.pathKeys].some((pathKey) => input.touchedPathKeys.has(pathKey));
}

function estimateBudgetTokens(messages: ChatMessage[], toolDefTokens: number): number {
  let total = Math.max(0, Math.floor(toolDefTokens));
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

type LiveToolResult = {
  index: number;
  content: string;
  contentTokens: number;
  toolCallId: string;
  toolCallIdTokens: number;
};

function collectLiveToolResults(messages: ChatMessage[]): LiveToolResult[] {
  const live: LiveToolResult[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== "tool" || isPrunedToolResult(message)) {
      continue;
    }
    live.push({
      index: i,
      content: message.content,
      contentTokens: estimateTokens(message.content),
      toolCallId: message.tool_call_id,
      toolCallIdTokens: estimateTokens(message.tool_call_id),
    });
  }
  return live;
}

function distributeTokenBudget(
  needs: Array<{ index: number; tokens: number }>,
  totalTokens: number,
): Map<number, number> {
  const budgetByIndex = new Map<number, number>();
  const sorted = [...needs].sort((a, b) => a.tokens - b.tokens);
  let remaining = Math.max(0, Math.floor(totalTokens));
  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    const left = sorted.length - i;
    const share = left > 0 ? Math.floor(remaining / left) : 0;
    const granted = Math.max(0, Math.min(item.tokens, share));
    budgetByIndex.set(item.index, granted);
    remaining -= granted;
  }
  return budgetByIndex;
}

function truncateToolContentToBudget(content: string, contentBudgetChars: number): string {
  if (content.length <= contentBudgetChars) {
    return content;
  }
  const safeBudgetChars = Math.max(0, Math.floor(contentBudgetChars));
  const headChars = Math.floor(safeBudgetChars * 0.7);
  const tailChars = Math.max(0, safeBudgetChars - headChars);
  const head = headChars > 0 ? content.slice(0, headChars) : "";
  const tail = tailChars > 0 ? content.slice(content.length - tailChars) : "";
  return `${head}${HARD_BUDGET_TOOL_RESULT_NOTICE}${tail}`;
}

export function enforceHardBudget(
  messages: ChatMessage[],
  toolDefTokens: number,
  hardLimitTokens: number,
): {
  messages: ChatMessage[];
  ok: boolean;
  estimate: number;
} {
  const hardLimit = Math.max(1, Math.floor(hardLimitTokens));
  const defs = Math.max(0, Math.floor(toolDefTokens));
  let nextMessages = messages;
  let estimate = estimateBudgetTokens(nextMessages, defs);
  if (estimate <= hardLimit) {
    return { messages: nextMessages, ok: true, estimate };
  }

  const stage2Target = Math.max(1, hardLimit - defs);
  const stage2 = pruneToolResults(nextMessages, {
    triggerTokens: stage2Target,
    targetTokens: stage2Target,
    keepRecentToolResults: 1,
  });
  nextMessages = stage2.messages;
  estimate = estimateBudgetTokens(nextMessages, defs);
  if (estimate <= hardLimit) {
    return { messages: nextMessages, ok: true, estimate };
  }

  const liveToolResults = collectLiveToolResults(nextMessages);
  if (liveToolResults.length === 0) {
    return { messages: nextMessages, ok: false, estimate };
  }
  const liveByIndex = new Map<number, LiveToolResult>(
    liveToolResults.map((item) => [item.index, item]),
  );
  let fixedTokens = defs;
  const truncationNoticeTokens = estimateTokens(HARD_BUDGET_TOOL_RESULT_NOTICE);
  for (let i = 0; i < nextMessages.length; i += 1) {
    const message = nextMessages[i];
    if (!message) {
      continue;
    }
    const live = liveByIndex.get(i);
    if (live) {
      fixedTokens += live.toolCallIdTokens + truncationNoticeTokens;
      continue;
    }
    fixedTokens += estimateMessageTokens(message);
  }
  const available = hardLimit - fixedTokens;
  if (available <= 0) {
    return { messages: nextMessages, ok: false, estimate };
  }
  const contentBudgetByIndex = distributeTokenBudget(
    liveToolResults.map((item) => ({ index: item.index, tokens: item.contentTokens })),
    available,
  );
  let changed = false;
  const stage3Messages = [...nextMessages];
  for (const live of liveToolResults) {
    const tokenBudget = contentBudgetByIndex.get(live.index) ?? 0;
    const charBudget = Math.max(0, tokenBudget * 3);
    if (live.content.length <= charBudget) {
      continue;
    }
    changed = true;
    stage3Messages[live.index] = {
      role: "tool",
      tool_call_id: live.toolCallId,
      content: truncateToolContentToBudget(live.content, charBudget),
    };
  }
  nextMessages = changed ? stage3Messages : nextMessages;
  estimate = estimateBudgetTokens(nextMessages, defs);
  return { messages: nextMessages, ok: estimate <= hardLimit, estimate };
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const messages: ChatMessage[] = [...options.baseMessages];
  const toolSchemas = options.tools.getSchemas();
  const toolDefinitionTokens = estimateTokens(JSON.stringify(toolSchemas));
  let finalText = "";
  let finalReasoning = "";
  let usage: Usage | undefined;
  let toolCallCount = 0;
  let finishedSteps = 0;
  const seenToolErrors = new Set<string>();
  // Failure-streak breaker: consecutive failures this turn (success resets).
  // Keyed by tool, except edit_file which is keyed by file so one bad file does
  // not disable edits elsewhere. Edits sent in one step cannot react to each
  // other's errors, so a step adds at most one failure per file.
  const streakWarn = Math.max(2, options.streakWarn ?? 3);
  const streakBlock = Math.max(streakWarn + 1, options.streakBlock ?? 5);
  const failStreak = new Map<string, { count: number; step: number }>();
  const injectedConventionIds = new Set<number>();
  const conventionsCwd = options.conventions?.cwd ?? "";
  let conventionRunTokenBudgetRemaining = 6000;
  let pendingConventionRecords: PendingConventionInjection[] = [];

  try {
    let hardLimitDisabledNotified = false;
    for (let step = 1; step <= options.maxSteps; step += 1) {
    throwIfAborted(options.signal);
    finishedSteps = step;
    if (options.consumeNotifications) {
      const notice = await options.consumeNotifications();
      if (notice.trim()) {
        messages.push({
          role: "user",
          content: `[Notifications]\n${notice}`,
        });
      }
    }
    if (step === options.maxSteps) {
      messages.push({
        role: "user",
        content: FINAL_STEP_SYSTEM_MESSAGE,
      });
    }
    if (options.pruneContext) {
      const pruned = pruneToolResults(messages, options.pruneContext);
      if (pruned.prunedCount > 0) {
        messages.length = 0;
        messages.push(...pruned.messages);
        options.onContextPruned?.({
          step,
          prunedCount: pruned.prunedCount,
          beforeTokens: pruned.beforeTokens,
          afterTokens: pruned.afterTokens,
        });
      }
      if (
        typeof options.pruneContext.hardLimitTokens === "number" &&
        options.pruneContext.hardLimitTokens > 0
      ) {
        const budget = enforceHardBudget(
          messages,
          toolDefinitionTokens,
          options.pruneContext.hardLimitTokens,
        );
        if (budget.messages !== messages) {
          messages.length = 0;
          messages.push(...budget.messages);
        }
        options.onContextBudget?.({
          step,
          estimateTokens: budget.estimate,
          hardLimitTokens: options.pruneContext.hardLimitTokens,
          ok: budget.ok,
        });
        if (!budget.ok) {
          const error = new Error(
            `Context budget exceeded: estimated ${budget.estimate} tokens exceeds hard limit ${options.pruneContext.hardLimitTokens}.`,
          );
          (error as { name?: string }).name = "ContextBudgetExceededError";
          throw error;
        }
      } else if (!hardLimitDisabledNotified) {
        hardLimitDisabledNotified = true;
        options.onHardLimitDisabled?.();
      }
    }
    if (pendingConventionRecords.length > 0) {
      pendingConventionRecords = pendingConventionRecords.flatMap((record) => {
        if (record.active) {
          return [record];
        }
        const toolMessage = messages.find(
          (message) =>
            message.role === "tool" &&
            "tool_call_id" in message &&
            message.tool_call_id === record.toolCallId,
        );
        if (!toolMessage) {
          return [];
        }
        if (
          typeof toolMessage.content !== "string" ||
          !isNoteDelivered(toolMessage.content, record.renderedLine)
        ) {
          return [];
        }
        return [{ ...record, active: true }];
      });
    }

    let assistantText = "";
    let assistantReasoning = "";
    const toolCalls: ChatToolCall[] = [];
    let stepUsage: Usage | undefined;
    let firstDeltaAt: number | undefined;
    let firstReasoningAt: number | undefined;
    let firstContentOrToolAt: number | undefined;
    const requestStartedAt = performance.now();
    options.onModelRequestStart?.({ step });
    const requestAbort = new AbortController();
    const forwardAbort = () => requestAbort.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        requestAbort.abort();
      } else {
        options.signal.addEventListener("abort", forwardAbort, { once: true });
      }
    }
    options.onModelRequestControl?.({ step, abort: () => requestAbort.abort() });

    let assistantProviderData: { anthropic_content?: Array<Record<string, unknown>> } | undefined;
    let requestAbortError: unknown = null;
    try {
      for await (const event of options.model.chat(messages, {
        signal: requestAbort.signal,
        tools: toolSchemas,
      })) {
        if (event.type === "content") {
          assistantText += event.text;
          options.onContent(event.text);
          if (firstDeltaAt === undefined) {
            firstDeltaAt = performance.now();
            options.onModelFirstDelta?.({ step, kind: "content" });
          }
          if (firstContentOrToolAt === undefined) {
            firstContentOrToolAt = performance.now();
          }
        } else if (event.type === "reasoning") {
          assistantReasoning += event.text;
          if (options.showReasoning) {
            options.onReasoning(event.text);
          }
          if (firstReasoningAt === undefined) {
            firstReasoningAt = performance.now();
          }
          if (firstDeltaAt === undefined) {
            firstDeltaAt = firstReasoningAt;
            options.onModelFirstDelta?.({ step, kind: "reasoning" });
          }
        } else if (event.type === "usage") {
          usage = event.usage;
          stepUsage = event.usage;
        } else if (event.type === "tool_call") {
          toolCalls.push({
            id: event.id,
            type: "function",
            function: {
              name: event.name,
              arguments: event.arguments,
            },
          });
          if (firstDeltaAt === undefined) {
            firstDeltaAt = performance.now();
            options.onModelFirstDelta?.({ step, kind: "tool_call" });
          }
          if (firstContentOrToolAt === undefined) {
            firstContentOrToolAt = performance.now();
          }
        } else if (event.type === "done") {
          assistantProviderData = event.providerData;
        }
      }
    } catch (error) {
      requestAbortError = error;
    } finally {
      if (options.signal) {
        options.signal.removeEventListener("abort", forwardAbort);
      }
      const requestEndedAt = performance.now();
      const timeToFirstTokenMs =
        firstDeltaAt !== undefined ? firstDeltaAt - requestStartedAt : undefined;
      const reasoningMs =
        firstReasoningAt !== undefined &&
        firstContentOrToolAt !== undefined &&
        firstReasoningAt <= firstContentOrToolAt
          ? firstContentOrToolAt - firstReasoningAt
          : undefined;
      options.onModelRequestEnd?.({
        step,
        totalMs: requestEndedAt - requestStartedAt,
        timeToFirstTokenMs,
        reasoningMs,
        usage: stepUsage,
      });
    }
    if (requestAbortError) {
      const requestOnlyAbort =
        requestAbort.signal.aborted &&
        !(options.signal?.aborted) &&
        isAbortError(requestAbortError);
      if (requestOnlyAbort && options.continueOnRequestAbort) {
        messages.push({
          role: "user",
          content:
            "[System] The previous model request was terminated by patrol. Continue from current context; keep finished work and proceed.",
        });
        continue;
      }
      throw requestAbortError;
    }

    finalText = assistantText;
    finalReasoning = assistantReasoning;

    if (toolCalls.length === 0) {
      messages.push({
        role: "assistant",
        content: assistantText,
        reasoning_content: assistantReasoning || undefined,
        anthropic_content: assistantProviderData?.anthropic_content,
      });
      return {
        finalText,
        finalReasoning,
        usage,
        steps: step,
        toolCalls: toolCallCount,
        messages: [...messages],
        exhausted: false,
      };
    }

    messages.push({
      role: "assistant",
      content: assistantText,
      reasoning_content: assistantReasoning || undefined,
      tool_calls: toolCalls,
      anthropic_content: assistantProviderData?.anthropic_content,
    });

    const imageMessages: ChatMessage[] = [];
    for (const call of toolCalls) {
      throwIfAborted(options.signal);
      toolCallCount += 1;
      const touchedPaths = extractTouchedPaths(call.function.arguments);
      const normalizedTouchedPaths = options.conventions
        ? touchedPaths.map((value) => normalizeConventionPathKey(value, conventionsCwd))
        : [];
      const normalizedTool = normalizeToolName(call.function.name);
      options.onToolStart?.({
        callId: call.id,
        name: call.function.name,
        argumentsText: call.function.arguments,
      });
      const editPath = normalizedTool === "edit_file" ? touchedPaths[0] : undefined;
      const streakKey = editPath
        ? `edit_file\n${normalizeConventionPathKey(editPath, conventionsCwd)}`
        : call.function.name;
      const streakLabel = editPath ? `"edit_file" on ${editPath}` : `"${call.function.name}"`;
      const priorStreak = failStreak.get(streakKey);
      const priorFails = priorStreak?.count ?? 0;
      const countedThisStep = editPath !== undefined && priorStreak?.step === step;
      let result: Awaited<ReturnType<ToolRegistry["run"]>>;
      if (priorFails >= streakBlock && !countedThisStep) {
        result = {
          ok: false,
          output:
            `blocked by the failure-streak breaker: ${streakLabel} already failed ${priorFails} times this turn. ` +
            (editPath
              ? "Further edits to this file are disabled for this turn; other files can still be edited. Conclude and report the blocker if this file is required."
              : "Further calls to it are disabled for this turn — work around it with other tools, or conclude and report the blocker."),
          durationMs: 0,
          isError: true,
          executed: false,
        };
        options.onToolTrace(`  [tool] ${call.function.name} blocked (failure streak ${priorFails})`);
      } else {
        result = await options.tools.run(
          {
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          },
          (trace) => {
            const outcome = trace.ok ? "ok" : "error";
            options.onToolTrace(
              `  [tool] ${trace.name} ${trace.summary} (${outcome}, ${(
                trace.chars / 1000
              ).toFixed(1)}k chars)`,
            );
          },
          options.signal,
        );
      }
      let output = result.output;
      let lastErrorLine = "";
      if (!result.ok) {
        const streak = countedThisStep ? priorFails : priorFails + 1;
        // A call refused by the breaker must not open a new step for the file.
        if (result.executed !== false || priorFails < streakBlock) {
          failStreak.set(streakKey, { count: streak, step });
        }
        lastErrorLine = (result.output.split(/\r?\n/)[0] ?? "").slice(0, 140);
        if (countedThisStep) {
          // Already counted (and warned about) in this step.
        } else if (streak === streakWarn) {
          output +=
            `\n\n[System] ${streakLabel} has failed ${streak} times in a row this turn. ` +
            (editPath
              ? "Re-read the file now and copy old_string exactly from that output, one small edit at a time."
              : "Do NOT retry the same approach — switch tools, change the arguments materially, or explain the blocker in your final answer.");
        } else if (streak === streakBlock) {
          output += `\n\n[System] ${streakLabel} reached the failure-streak limit (${streakBlock}); further ${editPath ? "edits to this file" : "calls to it"} are blocked for this turn.`;
          try {
            options.onStreakTrip?.({
              toolName: call.function.name,
              failures: streak,
              lastError: lastErrorLine,
              lastArgs: call.function.arguments,
            });
          } catch {
            // memory write failures never break the loop
          }
        }
      } else {
        failStreak.delete(streakKey);
        try {
          options.onToolSucceeded?.({
            toolName: call.function.name,
            args: call.function.arguments,
          });
        } catch {
          // observation resolution failures never break the loop
        }
      }
      if (options.enrichToolError) {
        const key = `${call.function.name}\n${output.split(/\r?\n/)[0] ?? ""}`;
        if (!seenToolErrors.has(key)) {
          const extra = await options.enrichToolError({
            step,
            toolName: call.function.name,
            result: output,
          });
          if (extra) {
            output = `${output}\n\n${extra}`;
            seenToolErrors.add(key);
          }
        }
      }
      // Tool-returned images (e.g. MCP screenshots): ride in a follow-up user
      // message — the one shape every vision API accepts. It must come after
      // ALL results of this batch: Claude rejects anything between a tool_use
      // and its tool_result. Non-vision models get a text note instead.
      const images = result.images ?? [];
      const visionOk = options.model.supportsVision === true;
      if (images.length > 0 && !visionOk) {
        output += `\n[${images.length} image(s) omitted: the current model has no vision support]`;
      } else if (images.length > 0) {
        output += `\n[${images.length} image(s) from this tool are attached after this batch of tool results]`;
      }
      const outputForEvent = output;
      if (options.conventions) {
        if (options.conventions.onOutcome && pendingConventionRecords.length > 0) {
          const outcome = new Set<number>();
          const touchedPathSet = new Set(normalizedTouchedPaths);
          const executed = result.executed !== false;
          pendingConventionRecords = pendingConventionRecords.filter((record) => {
            if (!record.active) {
              return true;
            }
            if (
              shouldSettleConvention(record, {
                toolName: call.function.name,
                normalizedToolName: normalizedTool,
                touchedPathKeys: touchedPathSet,
                executed,
              })
            ) {
              outcome.add(record.factId);
              return false;
            }
            return true;
          });
          if (outcome.size > 0) {
            options.conventions.onOutcome([...outcome], result.ok);
          }
        }
        const matched = options.conventions.lookup({
          toolName: call.function.name,
          paths: touchedPaths,
        });
        const ranked = rankAndSelectConventions({
          candidates: matched,
          alreadyInjectedIds: injectedConventionIds,
          perInjectionTokenBudget: 1500,
          perRunRemainingTokenBudget: conventionRunTokenBudgetRemaining,
          headerTokenCost: CONVENTION_NOTES_HEADER_TOKEN_COST,
        });
        if (ranked.selected.length > 0) {
          const renderedLines = ranked.selected.map((item) => renderConventionNoteLine(item));
          output +=
            `\n\n${EXPERIENCE_NOTES_MARKER}\n` +
            renderedLines.join("\n");
          const selectedIds = ranked.selected.map((item) => item.id);
          for (const id of selectedIds) {
            injectedConventionIds.add(id);
          }
          conventionRunTokenBudgetRemaining = Math.max(
            0,
            conventionRunTokenBudgetRemaining - ranked.usedTokens,
          );
          options.conventions.onInjected?.(selectedIds);
          for (const [index, item] of ranked.selected.entries()) {
            const pathKeys = new Set<string>();
            const toolNames = new Set<string>();
            for (const hit of item.hits ?? []) {
              if (hit.kind === "tool" && hit.toolName) {
                toolNames.add(normalizeToolName(hit.toolName));
              }
              if ((hit.kind === "ext" || hit.kind === "glob") && hit.pathKey) {
                pathKeys.add(hit.pathKey);
              }
            }
            if (pathKeys.size === 0 && toolNames.size === 0) {
              continue;
            }
            pendingConventionRecords.push({
              factId: item.id,
              toolCallId: call.id,
              renderedLine: renderedLines[index] ?? "",
              pathKeys,
              toolNames,
              active: false,
            });
          }
        }
      }
      await options.onToolEvent({
        step,
        callId: call.id,
        name: call.function.name,
        argumentsText: call.function.arguments,
        result: outputForEvent,
        isError: result.isError,
        durationMs: result.durationMs,
      });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: stringifyToolResult(result.ok, output),
      });
      if (images.length > 0 && visionOk) {
        imageMessages.push({
          role: "user",
          content: `[Image output from tool "${call.function.name}" — ${images.length} image(s)]`,
          images,
          image_tool_call_id: call.id,
        });
      }
    }
    messages.push(...imageMessages);
    }

    return {
      finalText,
      finalReasoning,
      usage,
      steps: finishedSteps,
      toolCalls: toolCallCount,
      messages: [...messages],
      exhausted: true,
    };
  } catch (error) {
    if (error && typeof error === "object") {
      (error as { agentLoopMessages?: ChatMessage[] }).agentLoopMessages = [...messages];
    }
    throw error;
  }
}
