/** Auto-recorded tool trace must never be imitated into a reply nor
    concatenated into the assistant turn in context. */
import { describe, expect, test } from "bun:test";
import { stripAutoToolTrace } from "../src/app/turnSegments";

describe("stripAutoToolTrace (imitation safety net)", () => {
  test("strips an imitated trace block from the end of a reply", () => {
    const reply = "这是我的回复。\n\n[Auto-recorded tool calls of this turn - system log, not part of the reply; do not imitate]\nok   memory_save {\"type\":\"fact\"}";
    expect(stripAutoToolTrace(reply)).toBe("这是我的回复。");
  });
  test("leaves clean replies untouched", () => {
    expect(stripAutoToolTrace("普通回复，没有 trace。")).toBe("普通回复，没有 trace。");
  });
});
