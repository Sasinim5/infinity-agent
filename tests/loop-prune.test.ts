import { describe, expect, test } from "bun:test";
import { enforceHardBudget, pruneToolResults, runAgentLoop } from "../src/agent/loop";
import type { ChatMessage, ModelPort } from "../src/model/port";
import type { ToolRegistry } from "../src/tools/registry";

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

  test("prunes the image belonging to the pruned tool result", () => {
    const image = (id: string): ChatMessage => ({
      role: "user",
      content: `image ${id}`,
      images: [{ data: "x", mimeType: "image/png" }],
      image_tool_call_id: id,
    });
    const messages: ChatMessage[] = [
      { role: "tool", tool_call_id: "t1", content: "x".repeat(900) },
      { role: "tool", tool_call_id: "t2", content: "y".repeat(900) },
      image("t1"),
      image("t2"),
    ];
    const out = pruneToolResults(messages, {
      triggerTokens: 100,
      targetTokens: 1,
      keepRecentToolResults: 1,
    });
    expect("images" in out.messages[2]!).toBe(false);
    expect(out.messages[3]).toEqual(messages[3]);
  });
});

describe("runAgentLoop tool images", () => {
  test("keeps parallel tool results contiguous and appends images after them", async () => {
    const requests: ChatMessage[][] = [];
    const model: ModelPort = {
      modelName: "fake",
      available: true,
      supportsVision: true,
      async *chat(messages) {
        requests.push([...messages]);
        if (requests.length === 1) {
          for (const id of ["shot1", "shot2", "text"]) {
            yield { type: "tool_call", id, name: id, arguments: "{}" };
          }
        } else {
          yield { type: "content", text: "done" };
        }
        yield { type: "done" };
      },
      complete: async () => ({ text: "" }),
    };
    const tools = {
      getSchemas: () => [],
      run: async ({ name }: { name: string }) => ({
        ok: true,
        output: name,
        durationMs: 0,
        isError: false,
        images: name.startsWith("shot") ? [{ data: name, mimeType: "image/png" }] : undefined,
      }),
    } as unknown as ToolRegistry;

    await runAgentLoop({
      model,
      tools,
      baseMessages: [{ role: "user", content: "go" }],
      maxSteps: 5,
      showReasoning: false,
      onContent: () => {},
      onReasoning: () => {},
      onToolTrace: () => {},
      onToolEvent: async () => {},
    });

    expect(
      requests[1]!.slice(2).map((m) =>
        m.role === "tool" ? m.tool_call_id : "images" in m ? `image:${m.images?.[0]?.data}` : m.role,
      ),
    ).toEqual(["shot1", "shot2", "text", "image:shot1", "image:shot2"]);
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
