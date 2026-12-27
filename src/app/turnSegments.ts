export type PersistedTurnSegment =
  | { type: "text"; text: string }
  | {
      type: "tool";
      callId: string;
      tool: string;
      argsSummary: string;
      ok: boolean;
      durationMs: number;
      errorHead?: string;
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
    return segment.tool.length + segment.argsSummary.length + segment.callId.length + (segment.errorHead?.length ?? 0) + 20;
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
      ...(segment.errorHead ? { errorHead: truncate(segment.errorHead, 300) } : {}),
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
        const fixed = seg.tool.length + seg.callId.length + 20;
        const err = seg.errorHead ? truncate(seg.errorHead, 300) : "";
        let budget = remain - fixed;
        if (budget > 0) {
          const argsTarget = Math.min(seg.argsSummary.length, budget);
          const argsSummary = truncate(seg.argsSummary, argsTarget);
          budget -= argsSummary.length;
          let errorHead: string | undefined;
          if (err) {
            if (budget > 0) {
              errorHead = truncate(err, budget);
            }
          }
          out.push({ ...seg, argsSummary, ...(errorHead ? { errorHead } : {}) });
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

const READ_ONLY_TOOL_PATTERN =
  /^(read_file|grep|glob|list_dir|kb_search|kb_read|kb_outline|kb_expand|web_search|web_fetch|memory_search|todo_read|browser_snapshot|browser_tabs|browser_console|browser_screenshot)$/;

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncatePlain(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

const AUTO_TRACE_MARKER = "[Auto-recorded tool calls of this turn";

/**
 * Safety net: strip an imitated auto-tool-trace block from model output.
 * Models occasionally repeat the trace block into their own reply (the
 * structural injection fix prevents this; this cleans any residual case so
 * the persisted reply never contains system-log text).
 */
export function stripAutoToolTrace(text: string): string {
  const idx = text.indexOf(AUTO_TRACE_MARKER);
  if (idx < 0) {
    return text;
  }
  return text.slice(0, idx).trimEnd();
}

export function renderToolTrace(segments: PersistedTurnSegment[]): string {
  const toolSegments = segments.filter((segment): segment is Extract<PersistedTurnSegment, { type: "tool" }> =>
    segment.type === "tool"
  );
  if (toolSegments.length === 0) {
    return "";
  }
  const readOnlySuccessIndices = toolSegments
    .map((segment, idx) => ({ segment, idx }))
    .filter(({ segment }) => segment.ok && READ_ONLY_TOOL_PATTERN.test(segment.tool))
    .map(({ idx }) => idx);
  const keepReadOnly = new Set(readOnlySuccessIndices.slice(-5));
  const omittedCounts = new Map<string, number>();
  for (const idx of readOnlySuccessIndices) {
    if (!keepReadOnly.has(idx)) {
      const name = toolSegments[idx]!.tool;
      omittedCounts.set(name, (omittedCounts.get(name) ?? 0) + 1);
    }
  }

  const lines: string[] = [];
  let omittedSummaryAdded = false;
  for (let i = 0; i < toolSegments.length; i += 1) {
    const segment = toolSegments[i]!;
    const isReadOnlySuccess = segment.ok && READ_ONLY_TOOL_PATTERN.test(segment.tool);
    if (isReadOnlySuccess && !keepReadOnly.has(i)) {
      if (!omittedSummaryAdded && omittedCounts.size > 0) {
        const omittedTotal = [...omittedCounts.values()].reduce((sum, count) => sum + count, 0);
        const detail = [...omittedCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([tool, count]) => `${tool} x${count}`)
          .join(", ");
        lines.push(`... ${omittedTotal} more read-only calls omitted (${detail})`);
        omittedSummaryAdded = true;
      }
      continue;
    }

    const status = segment.ok ? "ok  " : "FAIL";
    lines.push(`${status} ${truncatePlain(segment.tool, 60)} ${truncatePlain(singleLine(segment.argsSummary), 160)}`.trimEnd());
    if (segment.errorHead) {
      lines.push(`     error: ${truncatePlain(singleLine(segment.errorHead), 300)}`);
    }
  }

  if (lines.length > 40) {
    const kept = lines.slice(-39);
    const omitted = lines.length - kept.length;
    return [
      `${AUTO_TRACE_MARKER} - system log, not part of the reply; do not imitate]`,
      `... ${omitted} earlier calls omitted`,
      ...kept,
    ].join("\n");
  }
  return [`${AUTO_TRACE_MARKER} - system log, not part of the reply; do not imitate]`, ...lines]
    .join("\n");
}
