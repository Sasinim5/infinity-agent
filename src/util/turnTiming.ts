import { performance } from "node:perf_hooks";
import type { Usage } from "../model/port";

type TurnStatus = "ok" | "error" | "aborted";

interface ModelRequestTimingInput {
  step: number;
  totalMs: number;
  timeToFirstTokenMs?: number;
  reasoningMs?: number;
  usage?: Usage;
}

interface ToolCallTiming {
  name: string;
  ms: number;
}

export interface TurnTimingSummary {
  status: TurnStatus;
  prep: {
    routerMs?: number;
    memoryMs?: number;
    kbMs?: number;
    web: {
      ran: boolean;
      ms?: number;
      timedOut?: boolean;
    };
    contextBuildMs?: number;
    totalMs?: number;
    estimatedPromptTokens?: number;
  };
  model: {
    steps: number;
    totalMs: number;
    totalInputTokens?: number;
    totalCachedInputTokens?: number;
    requests: Array<{
      step: number;
      totalMs: number;
      timeToFirstTokenMs?: number;
      reasoningMs?: number;
      inputTokens?: number;
      cachedInputTokens?: number;
      outputTokens?: number;
      tokensPerSecond?: number;
      estimatedPromptTokens?: number;
    }>;
  };
  tools: {
    totalMs: number;
    calls: ToolCallTiming[];
  };
  totals: {
    steps: number;
    turnMs: number;
    prepMs: number;
    modelMs: number;
    toolMs: number;
    otherMs: number;
  };
  error?: string;
}

function clampMs(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, value);
}

export class TurnTimingCollector {
  private readonly startedAt = performance.now();
  private routerMs?: number;
  private memoryMs?: number;
  private kbMs?: number;
  private webRan = false;
  private webMs?: number;
  private webTimedOut?: boolean;
  private contextBuildMs?: number;
  private prepTotalMs?: number;
  private estimatedPromptTokens?: number;
  private readonly modelRequests: TurnTimingSummary["model"]["requests"] = [];
  private readonly toolCalls: ToolCallTiming[] = [];

  markRouter(ms: number): void {
    this.routerMs = clampMs(ms);
  }

  markMemory(ms: number): void {
    this.memoryMs = clampMs(ms);
  }

  markKb(ms: number): void {
    this.kbMs = clampMs(ms);
  }

  markWeb(input: { ran: boolean; ms?: number; timedOut?: boolean }): void {
    this.webRan = input.ran;
    this.webMs = typeof input.ms === "number" ? clampMs(input.ms) : undefined;
    this.webTimedOut = input.timedOut;
  }

  markContextBuild(ms: number): void {
    this.contextBuildMs = clampMs(ms);
  }

  markEstimatedPromptTokens(tokens: number): void {
    if (Number.isFinite(tokens) && tokens >= 0) {
      this.estimatedPromptTokens = Math.round(tokens);
    }
  }

  markFirstModelRequestStart(): void {
    if (this.prepTotalMs !== undefined) {
      return;
    }
    this.prepTotalMs = clampMs(performance.now() - this.startedAt);
  }

  addModelRequest(input: ModelRequestTimingInput): void {
    const outputTokens = input.usage?.outputTokens;
    const totalMs = clampMs(input.totalMs);
    const timeToFirstTokenMs =
      typeof input.timeToFirstTokenMs === "number"
        ? clampMs(input.timeToFirstTokenMs)
        : undefined;
    const generationMs =
      typeof timeToFirstTokenMs === "number"
        ? Math.max(0, totalMs - timeToFirstTokenMs)
        : totalMs;
    const tokensPerSecond =
      typeof outputTokens === "number" && outputTokens > 0 && generationMs > 0
        ? outputTokens / (generationMs / 1000)
        : undefined;
    this.modelRequests.push({
      step: input.step,
      totalMs,
      timeToFirstTokenMs,
      reasoningMs:
        typeof input.reasoningMs === "number" ? clampMs(input.reasoningMs) : undefined,
      inputTokens: input.usage?.inputTokens,
      cachedInputTokens: input.usage?.cachedInputTokens,
      outputTokens,
      tokensPerSecond,
      estimatedPromptTokens:
        input.step === 1 ? this.estimatedPromptTokens : undefined,
    });
  }

  addToolCall(name: string, durationMs: number): void {
    this.toolCalls.push({ name, ms: clampMs(durationMs) });
  }

  finalize(input: { status: TurnStatus; steps: number; error?: string }): TurnTimingSummary {
    const turnMs = clampMs(performance.now() - this.startedAt);
    const modelMs = this.modelRequests.reduce((sum, item) => sum + item.totalMs, 0);
    const toolMs = this.toolCalls.reduce((sum, item) => sum + item.ms, 0);
    const prepMs =
      this.prepTotalMs !== undefined
        ? this.prepTotalMs
        : Math.max(0, turnMs - modelMs - toolMs);
    const hasInputTokens = this.modelRequests.some(
      (item) =>
        typeof item.inputTokens === "number" &&
        Number.isFinite(item.inputTokens) &&
        item.inputTokens >= 0,
    );
    const totalInputTokens = this.modelRequests.reduce((sum, item) => {
      if (
        typeof item.inputTokens === "number" &&
        Number.isFinite(item.inputTokens) &&
        item.inputTokens >= 0
      ) {
        return sum + item.inputTokens;
      }
      return sum;
    }, 0);
    const hasCachedInputTokens = this.modelRequests.some(
      (item) =>
        typeof item.cachedInputTokens === "number" &&
        Number.isFinite(item.cachedInputTokens) &&
        item.cachedInputTokens >= 0,
    );
    const totalCachedInputTokens = this.modelRequests.reduce((sum, item) => {
      if (
        typeof item.cachedInputTokens === "number" &&
        Number.isFinite(item.cachedInputTokens) &&
        item.cachedInputTokens >= 0
      ) {
        return sum + item.cachedInputTokens;
      }
      return sum;
    }, 0);
    return {
      status: input.status,
      prep: {
        routerMs: this.routerMs,
        memoryMs: this.memoryMs,
        kbMs: this.kbMs,
        web: {
          ran: this.webRan,
          ms: this.webMs,
          timedOut: this.webTimedOut,
        },
        contextBuildMs: this.contextBuildMs,
        totalMs: prepMs,
        estimatedPromptTokens: this.estimatedPromptTokens,
      },
      model: {
        steps: this.modelRequests.length,
        totalMs: modelMs,
        ...(hasInputTokens ? { totalInputTokens } : {}),
        ...(hasCachedInputTokens ? { totalCachedInputTokens } : {}),
        requests: this.modelRequests,
      },
      tools: {
        totalMs: toolMs,
        calls: this.toolCalls,
      },
      totals: {
        steps: input.steps,
        turnMs,
        prepMs,
        modelMs,
        toolMs,
        otherMs: Math.max(0, turnMs - prepMs - modelMs - toolMs),
      },
      ...(input.error ? { error: input.error } : {}),
    };
  }
}
