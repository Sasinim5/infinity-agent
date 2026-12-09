export type PersistedTurnSegment =
  | { type: "text"; text: string }
  | {
      type: "tool";
      callId: string;
      tool: string;
      argsSummary: string;
      ok: boolean;
      durationMs: number;
    }
  | {
      type: "pending_item";
      id: number | null;
      kind: "assumption" | "decision_needed" | "user_action";
      summary: string;
      chosenDefault: string | null;
      impact: string | null;
    }
  | { type: "notice"; text: string };

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function pushTextSegment(segments: PersistedTurnSegment[], text: string): void {
  if (!text) {
    return;
  }
  const last = segments[segments.length - 1];
  if (last && last.type === "text") {
    last.text += text;
    return;
  }
  segments.push({ type: "text", text });
}

export function parsePendingItemSegment(
  raw: string,
): Extract<PersistedTurnSegment, { type: "pending_item" }> | null {
  if (!raw) {
    return null;
  }
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const kind = typeof obj.kind === "string" ? obj.kind : "";
    if (
      kind !== "assumption" &&
      kind !== "decision_needed" &&
      kind !== "user_action"
    ) {
      return null;
    }
    const summary = typeof obj.summary === "string" ? obj.summary : "";
    if (!summary.trim()) {
      return null;
    }
    return {
      type: "pending_item",
      id: typeof obj.pending_id === "number" && Number.isFinite(obj.pending_id)
        ? Math.floor(obj.pending_id)
        : null,
      kind,
      summary: summary.trim(),
      chosenDefault: typeof obj.chosen_default === "string" && obj.chosen_default.trim()
        ? obj.chosen_default.trim()
        : null,
      impact: typeof obj.impact === "string" && obj.impact.trim()
        ? obj.impact.trim()
        : null,
    };
  } catch {
    return null;
  }
}

function segmentCharWeight(segment: PersistedTurnSegment): number {
  if (segment.type === "text") {
    return segment.text.length;
  }
  if (segment.type === "tool") {
    return segment.tool.length + segment.argsSummary.length + segment.callId.length + 20;
  }
  if (segment.type === "notice") {
    return segment.text.length;
  }
  return (
    segment.summary.length +
    (segment.chosenDefault?.length ?? 0) +
    (segment.impact?.length ?? 0) +
    20
  );
}

function normalizeSegment(segment: PersistedTurnSegment): PersistedTurnSegment {
  if (segment.type === "text") {
    return { type: "text", text: truncate(segment.text, 2000) };
  }
  if (segment.type === "notice") {
    return { type: "notice", text: truncate(segment.text, 500) };
  }
  if (segment.type === "tool") {
    return {
      type: "tool",
      callId: truncate(segment.callId, 120),
      tool: truncate(segment.tool, 80),
      argsSummary: truncate(segment.argsSummary, 320),
      ok: segment.ok,
      durationMs: Math.max(0, Math.floor(segment.durationMs || 0)),
    };
  }
  return {
    type: "pending_item",
    id: segment.id,
    kind: segment.kind,
    summary: truncate(segment.summary, 500),
    chosenDefault: segment.chosenDefault ? truncate(segment.chosenDefault, 320) : null,
    impact: segment.impact ? truncate(segment.impact, 320) : null,
  };
}

export function compactTurnSegments(
  input: PersistedTurnSegment[],
  options?: { maxSegments?: number; maxChars?: number },
): PersistedTurnSegment[] {
  const maxSegments = Math.max(1, options?.maxSegments ?? 240);
  const maxChars = Math.max(200, options?.maxChars ?? 12000);
  const out: PersistedTurnSegment[] = [];
  let used = 0;
  for (const raw of input) {
    if (out.length >= maxSegments) {
      break;
    }
    const seg = normalizeSegment(raw);
    const w = segmentCharWeight(seg);
    if (used + w > maxChars) {
      if (seg.type === "text") {
        const remain = maxChars - used;
        if (remain > 32) {
          out.push({ type: "text", text: truncate(seg.text, remain) });
        }
      } else if (seg.type === "tool") {
        const remain = maxChars - used;
        const argsBudget = remain - (seg.tool.length + seg.callId.length + 20);
        if (argsBudget > 0) {
          out.push({ ...seg, argsSummary: truncate(seg.argsSummary, argsBudget) });
        }
      } else if (seg.type === "notice") {
        const remain = maxChars - used;
        if (remain > 24) {
          out.push({ type: "notice", text: truncate(seg.text, remain) });
        }
      }
      break;
    }
    out.push(seg);
    used += w;
  }
  return out;
}
