import { describe, expect, test } from "bun:test";
import { enforceHardBudget, pruneToolResults } from "../src/agent/loop";
import type { ChatMessage } from "../src/model/port";

const OMITTED = "[output omitted to save context - re-run the tool if you need it again]";

describe("pruneToolResults", () => {
  test("no-op when under trigger", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "ok" },
      { role: "tool", tool_call_id: "c1", content: "tiny" },
    ];
    const out = pruneToolResults(messages, {
      triggerTokens: 1000,
      targetTokens: 700,
      keepRecentToolResults: 1,
    });

    expect(out.prunedCount).toBe(0);
    expect(out.messages).toBe(messages);
  });

  test("prunes oldest tool results first and keeps last N", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "assistant", content: "tool calls", tool_calls: [
        { id: "c1", type: "function", function: { name: "a", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "b", arguments: "{}" } },
        { id: "c3", type: "function", function: { name: "c", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "c1", content: "x".repeat(900) },
      { role: "tool", tool_call_id: "c2", content: "y".repeat(900) },
      { role: "tool", tool_call_id: "c3", content: "z".repeat(900) },
    ];
    const out = pruneToolResults(messages, {
      triggerTokens: 200,
      targetTokens: 120,
      keepRecentToolResults: 1,
    });
    expect(out.prunedCount).toBeGreaterThan(0);
    expect((out.messages[2] as Extract<ChatMessage, { role: "tool" }>).content).toBe(OMITTED);
    expect((out.messages[3] as Extract<ChatMessage, { role: "tool" }>).content).toBe(OMITTED);
    expect((out.messages[4] as Extract<ChatMessage, { role: "tool" }>).content).toBe("z".repeat(900));
  });

  test("stops pruning once target is reached", () => {
    const messages: ChatMessage[] = [
      { role: "tool", tool_call_id: "c1", content: "a".repeat(1000) },
      { role: "tool", tool_call_id: "c2", content: "b".repeat(1000) },
      { role: "tool", tool_call_id: "c3", content: "c".repeat(1000) },
    ];
    const out = pruneToolResults(messages, {
      triggerTokens: 100,
      targetTokens: 500,
      keepRecentToolResults: 1,
    });
    expect(out.afterTokens).toBeLessThanOrEqual(500);
    expect((out.messages[2] as Extract<ChatMessage, { role: "tool" }>).content).toBe("c".repeat(1000));
  });

  test("is idempotent on already pruned messages", () => {
    const messages: ChatMessage[] = [
      { role: "tool", tool_call_id: "c1", content: OMITTED },
      { role: "tool", tool_call_id: "c2", content: "x".repeat(800) },
    ];
    const first = pruneToolResults(messages, {
      triggerTokens: 100,
      targetTokens: 80,
      keepRecentToolResults: 0,
    });
    const second = pruneToolResults(first.messages, {
      triggerTokens: 100,
      targetTokens: 80,
      keepRecentToolResults: 0,
    });
    expect(second.prunedCount).toBe(0);
    expect(second.messages).toEqual(first.messages);
  });

  test("does not mutate non-tool messages and keeps tool-call pairing shape", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "u" },
      { role: "assistant", content: "", tool_calls: [
        { id: "t1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } },
        { id: "t2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"b\"}" } },
      ] },
      { role: "tool", tool_call_id: "t1", content: "x".repeat(1200) },
      { role: "tool", tool_call_id: "t2", content: "y".repeat(1200) },
      { role: "assistant", content: "done" },
    ];
    const out = pruneToolResults(messages, {
      triggerTokens: 150,
      targetTokens: 120,
      keepRecentToolResults: 0,
    });
    expect(out.messages.length).toBe(messages.length);
    expect(out.messages[0]).toEqual(messages[0]);
    expect(out.messages[1]).toEqual(messages[1]);
    expect(out.messages[2]).toEqual(messages[2]);
    const toolIds = out.messages
      .filter((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool")
      .map((m) => m.tool_call_id);
    expect(toolIds).toEqual(["t1", "t2"]);
  });
});

  describe("enforceHardBudget", () => {
    test("reduces six huge tool results below the hard limit via stage 2/3", () => {
      const messages: ChatMessage[] = Array.from({ length: 6 }, (_, idx) => ({
        role: "tool",
        tool_call_id: `c${idx + 1}`,
        content: "x".repeat(30000),
      }));
      const out = enforceHardBudget(messages, 100, 5500);
      expect(out.ok).toBe(true);
      expect(out.estimate).toBeLessThanOrEqual(5500);
      const tools = out.messages.filter((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool");
      expect(tools.slice(0, 5).every((m) => m.content === OMITTED)).toBe(true);
      expect(tools[5]?.content).toContain("[... truncated to fit the model context window ...]");
    expect(tools[5]?.content.startsWith("x")).toBe(true);
    expect(tools[5]?.content.endsWith("x")).toBe(true);
    });

    test("fails when mostly non-tool history alone exceeds the hard limit", () => {
      const messages: ChatMessage[] = [
        { role: "user", content: "a".repeat(100000) },
        { role: "assistant", content: "b".repeat(100000) },
      ];
      const out = enforceHardBudget(messages, 0, 1000);
      expect(out.ok).toBe(false);
      expect(out.estimate).toBeGreaterThan(1000);
    });

    test("leaves messages untouched when already under hard limit", () => {
      const messages: ChatMessage[] = [
        { role: "tool", tool_call_id: "c1", content: "x".repeat(3000) },
        { role: "assistant", content: "done" },
      ];
      const out = enforceHardBudget(messages, 100, 12000);
      expect(out.ok).toBe(true);
      expect(out.messages).toBe(messages);
    });
  });
