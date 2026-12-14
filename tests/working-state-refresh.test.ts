import { describe, expect, test } from "bun:test";
import { buildWorkingStatePrompt, shouldRefreshWorkingState } from "../src/topics/topics";

describe("turn-end working_state refresh", () => {
  test("plain chat turn does not refresh", () => {
    expect(
      shouldRefreshWorkingState({ answer: "hi", tools: [{ tool: "read_file", argsSummary: "a", ok: true }], todos: [] }),
    ).toBe(false);
  });

  test("open todos trigger refresh", () => {
    expect(
      shouldRefreshWorkingState({ answer: "x", tools: [], todos: [{ content: "t", status: "pending" }] }),
    ).toBe(true);
  });

  test("write tools trigger refresh even without todos", () => {
    expect(
      shouldRefreshWorkingState({ answer: "x", tools: [{ tool: "edit_file", argsSummary: "a.ts", ok: true }], todos: [] }),
    ).toBe(true);
  });

  test("prompt carries tool process, failures and todos, truncated to last N", () => {
    const tools = Array.from({ length: 70 }, (_, i) => ({ tool: "shell", argsSummary: `cmd${i}`, ok: i !== 69 }));
    const prompt = buildWorkingStatePrompt("old state", {
      answer: "done part",
      tools,
      todos: [{ content: "fix tests", status: "in_progress" }],
    });
    expect(prompt).toContain("old state");
    expect(prompt).toContain("[in_progress] fix tests");
    expect(prompt).toContain("FAILED shell cmd69");
    expect(prompt).not.toContain("cmd9\n");
    expect(prompt).toContain("last 60 of 70");
  });

  test("prompt shows placeholder when final answer is empty", () => {
    const prompt = buildWorkingStatePrompt("old", { answer: "", tools: [], todos: [] });
    expect(prompt).toContain("Final answer this turn:\n(no final answer this turn)");
  });
});
