import { describe, expect, test } from "bun:test";
import {
  compactTurnSegments,
  parsePendingItemSegment,
  pushTextSegment,
  type PersistedTurnSegment,
} from "../src/app/turnSegments";

describe("turnSegments helpers", () => {
  test("merges adjacent text chunks", () => {
    const segments: PersistedTurnSegment[] = [];
    pushTextSegment(segments, "hello");
    pushTextSegment(segments, " world");
    expect(segments).toEqual([{ type: "text", text: "hello world" }]);
  });

  test("parses log_for_user payload into pending item segment", () => {
    const parsed = parsePendingItemSegment(
      JSON.stringify({
        pending_id: 8,
        kind: "decision_needed",
        summary: "Select target region",
        chosen_default: "us-east",
        impact: "Deployment stays blocked until confirmed",
      }),
    );
    expect(parsed).toEqual({
      type: "pending_item",
      id: 8,
      kind: "decision_needed",
      summary: "Select target region",
      chosenDefault: "us-east",
      impact: "Deployment stays blocked until confirmed",
    });
  });

  test("compacts oversized segments deterministically", () => {
    const compacted = compactTurnSegments(
      [
        { type: "text", text: "a".repeat(300) },
        { type: "tool", callId: "c1", tool: "shell", argsSummary: "x".repeat(400), ok: true, durationMs: 1200 },
        { type: "notice", text: "n".repeat(200) },
      ],
      { maxChars: 420, maxSegments: 10 },
    );
    expect(compacted.length).toBeGreaterThan(0);
    expect(compacted[0]?.type).toBe("text");
    expect((compacted[0] as Extract<PersistedTurnSegment, { type: "text" }>).text.length).toBeLessThanOrEqual(300);
    expect(compacted.some((s) => s.type === "tool")).toBe(true);
  });
});
