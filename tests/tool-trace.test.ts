import { describe, expect, test } from "bun:test";
import { renderToolTrace, type PersistedTurnSegment } from "../src/app/turnSegments";

describe("renderToolTrace", () => {
  const header = "[Auto-recorded tool calls of this turn - system log, not part of the reply; do not imitate]";

  test("returns empty when no tool segments", () => {
    expect(renderToolTrace([{ type: "text", text: "hello" }])).toBe("");
  });

  test("renders failed tool with error head", () => {
    const trace = renderToolTrace([
      {
        type: "tool",
        callId: "c1",
        tool: "shell",
        argsSummary: "command=build",
        ok: false,
        durationMs: 20,
        errorHead: "line1\nline2",
      },
    ]);
    expect(trace).toContain(header);
    expect(trace).toContain("FAIL shell command=build");
    expect(trace).toContain("error: line1 line2");
  });

  test("collapses old successful read-only calls", () => {
    const segments: PersistedTurnSegment[] = [];
    for (let i = 0; i < 8; i += 1) {
      segments.push({
        type: "tool",
        callId: `r${i}`,
        tool: "read_file",
        argsSummary: `path=f${i}.ts`,
        ok: true,
        durationMs: 1,
      });
    }
    segments.push({
      type: "tool",
      callId: "g1",
      tool: "grep",
      argsSummary: "pattern=x",
      ok: true,
      durationMs: 1,
    });
    segments.push({
      type: "tool",
      callId: "g2",
      tool: "grep",
      argsSummary: "pattern=y",
      ok: true,
      durationMs: 1,
    });
    const trace = renderToolTrace(segments);
    expect(trace).toContain("... 5 more read-only calls omitted (read_file x5)");
    expect(trace).toContain("ok   read_file path=f7.ts");
    expect(trace).toContain("ok   grep pattern=y");
  });

  test("caps trace body lines at 40", () => {
    const segments: PersistedTurnSegment[] = Array.from({ length: 30 }, (_, i) => ({
      type: "tool",
      callId: `c${i}`,
      tool: "shell",
      argsSummary: `command=${i}`,
      ok: false,
      durationMs: 1,
      errorHead: `err ${i}`,
    }));
    const trace = renderToolTrace(segments);
    const lines = trace.split("\n");
    expect(lines[0]).toBe(header);
    expect(lines.slice(1).length).toBeLessThanOrEqual(40);
    expect(trace).toContain("earlier calls omitted");
  });

  test("is deterministic for same input", () => {
    const segments: PersistedTurnSegment[] = [
      { type: "tool", callId: "1", tool: "read_file", argsSummary: "a", ok: true, durationMs: 1 },
      { type: "tool", callId: "2", tool: "shell", argsSummary: "b", ok: false, durationMs: 1, errorHead: "oops" },
    ];
    expect(renderToolTrace(segments)).toBe(renderToolTrace(segments));
  });
});
