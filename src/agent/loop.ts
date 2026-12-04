import type {
  ChatMessage,
  ChatToolCall,
  ModelPort,
  Usage,
} from "../model/port";
import type { ToolRegistry } from "../tools/registry";

export interface AgentLoopResult {
  finalText: string;
  finalReasoning: string;
  usage?: Usage;
  steps: number;
  toolCalls: number;
  /** True when the loop stopped because maxSteps was exhausted (no natural final answer). */
  exhausted: boolean;
}

export interface AgentLoopOptions {
  model: ModelPort;
  tools: ToolRegistry;
  baseMessages: ChatMessage[];
  maxSteps: number;
  signal?: AbortSignal;
  showReasoning: boolean;
  onContent: (text: string) => void;
  onReasoning: (text: string) => void;
  onToolTrace: (text: string) => void;
  onToolStart?: (input: { callId: string; name: string; argumentsText: string }) => void;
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
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("Aborted");
    (error as { name?: string }).name = "AbortError";
    throw error;
  }
}

function stringifyToolResult(ok: boolean, output: string): string {
  return ok ? output : `error: ${output}`;
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const messages: ChatMessage[] = [...options.baseMessages];
  const toolSchemas = options.tools.getSchemas();
  let finalText = "";
  let finalReasoning = "";
  let usage: Usage | undefined;
  let toolCallCount = 0;
  let finishedSteps = 0;
  const seenToolErrors = new Set<string>();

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
        content:
          "[System] This is your FINAL step: the step budget is exhausted. Do NOT call any more tools. Write your final answer now, summarizing what you accomplished and what remains unfinished.",
      });
    }

    let assistantText = "";
    let assistantReasoning = "";
    const toolCalls: ChatToolCall[] = [];

    let assistantProviderData: { anthropic_content?: Array<Record<string, unknown>> } | undefined;
    for await (const event of options.model.chat(messages, {
      signal: options.signal,
      tools: toolSchemas,
    })) {
      if (event.type === "content") {
        assistantText += event.text;
        options.onContent(event.text);
      } else if (event.type === "reasoning") {
        assistantReasoning += event.text;
        if (options.showReasoning) {
          options.onReasoning(event.text);
        }
      } else if (event.type === "usage") {
        usage = event.usage;
      } else if (event.type === "tool_call") {
        toolCalls.push({
          id: event.id,
          type: "function",
          function: {
            name: event.name,
            arguments: event.arguments,
          },
        });
      } else if (event.type === "done") {
        assistantProviderData = event.providerData;
      }
    }

    finalText = assistantText;
    finalReasoning = assistantReasoning;

    if (toolCalls.length === 0) {
      return {
        finalText,
        finalReasoning,
        usage,
        steps: step,
        toolCalls: toolCallCount,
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

    for (const call of toolCalls) {
      throwIfAborted(options.signal);
      toolCallCount += 1;
      options.onToolStart?.({
        callId: call.id,
        name: call.function.name,
        argumentsText: call.function.arguments,
      });
      const result = await options.tools.run(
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
      );
      let output = result.output;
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
      await options.onToolEvent({
        step,
        callId: call.id,
        name: call.function.name,
        argumentsText: call.function.arguments,
        result: output,
        isError: result.isError,
        durationMs: result.durationMs,
      });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: stringifyToolResult(result.ok, output),
      });
    }
  }

  return {
    finalText,
    finalReasoning,
    usage,
    steps: finishedSteps,
    toolCalls: toolCallCount,
    exhausted: true,
  };
}
