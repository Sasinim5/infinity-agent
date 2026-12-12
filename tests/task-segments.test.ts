import { describe, expect, test } from "bun:test";
import { buildTaskSegments } from "../src/tasks/service";
import type { PersistedTurnSegment } from "../src/app/turnSegments";

const tool = (n: number): PersistedTurnSegment => ({
  type: "tool", callId: `c${n}`, tool: "read_file", argsSummary: "x", ok: true, durationMs: 5,
});

describe("buildTaskSegments", () => {
  test("keeps process order and the full final report", () => {
    const report = "R".repeat(9000);
    const out = buildTaskSegments([
      { type: "text", text: "plan" }, tool(1), { type: "text", text: "mid" }, tool(2),
      { type: "text", text: report },
    ]);
    expect(out.map((s) => s.type)).toEqual(["text", "tool", "text", "tool", "text"]);
    expect((out[4] as { text: string }).text).toBe(report);
  });

  test("final report survives even when the process exceeds the budget", () => {
    const many: PersistedTurnSegment[] = [];
    for (let i = 0; i < 700; i++) many.push(tool(i));
    many.push({ type: "text", text: "FINAL" });
    const out = buildTaskSegments(many);
    expect(out[out.length - 1]).toEqual({ type: "text", text: "FINAL" });
  });
});
