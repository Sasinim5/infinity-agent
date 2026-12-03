import type { RouteMethod } from "../store/db";

export function printTopicSwitch(action: "switch" | "create", title: string): void {
  if (action === "switch") {
    process.stdout.write(`[switched to topic: ${title}]\n`);
  } else {
    process.stdout.write(`[new topic: ${title}]\n`);
  }
}

export function formatStatusLine(input: {
  sessionTitle?: string;
  sessionCwd?: string;
  topicTitle: string;
  score: number | null;
  method: RouteMethod;
  steps: number;
  toolCalls: number;
  contextTokens: number;
  usageIn?: number;
  usageOut?: number;
  memoryItems?: number;
  kbItems?: number;
  conflictCheckCount?: number;
  compactedFacts?: number;
  modelId?: string;
  webResults?: number;
  webTimedOut?: boolean;
}): string {
  const score = input.score !== null ? input.score.toFixed(2) : "--";
  const inTok = input.usageIn ?? 0;
  const outTok = input.usageOut ?? 0;
  const ctxK = (input.contextTokens / 1000).toFixed(1);
  const inK = (inTok / 1000).toFixed(1);
  const outK = (outTok / 1000).toFixed(1);
  const memItems = input.memoryItems ?? 0;
  const kbItems = input.kbItems ?? 0;
  const conflict = input.conflictCheckCount ?? 0;
  const compacted =
    typeof input.compactedFacts === "number" && input.compactedFacts > 0
      ? ` | ↻ compacted (+${input.compactedFacts} facts)`
      : "";
  const modelText = input.modelId ? ` | model ${input.modelId}` : "";
  const webText = input.webTimedOut
    ? " | web timeout"
    : typeof input.webResults === "number"
      ? ` | web ${input.webResults}`
      : "";
  const sessionText =
    input.sessionTitle && input.sessionCwd
      ? ` | session ${input.sessionTitle} @ ${input.sessionCwd}`
      : "";
  return `-> ${input.topicTitle} (${score}, ${input.method})${sessionText} | steps ${input.steps} | tools ${input.toolCalls} | ctx ${ctxK}k tok | mem ${memItems} | kb ${kbItems} | conflict-check ${conflict}${webText} | in ${inK}k / out ${outK}k${modelText}${compacted}`;
}
