import { describe, expect, test } from "bun:test";
import { buildTaskResumeMessages } from "../src/tasks/service";
import type { ChatMessage } from "../src/model/port";

describe("buildTaskResumeMessages", () => {
  test("uses fresh system head plus saved transcript and new user feedback", () => {
    const contextMessages: ChatMessage[] = [
      { role: "system", content: "fresh system prompt" },
      { role: "user", content: "current feedback" },
    ];
    const transcriptMessages: ChatMessage[] = [
      { role: "system", content: "old system prompt" },
      { role: "user", content: "initial prompt" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "file content" },
      { role: "assistant", content: "partial result" },
    ];

    const out = buildTaskResumeMessages(contextMessages, transcriptMessages, "REVIEW FEEDBACK...");

    expect(out[0]).toEqual({ role: "system", content: "fresh system prompt" });
    expect(out.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    expect((out[2] as Extract<ChatMessage, { role: "assistant" }>).tool_calls?.[0]?.id).toBe("c1");
    expect((out[3] as Extract<ChatMessage, { role: "tool" }>).tool_call_id).toBe("c1");
    expect(out[out.length - 1]).toEqual({ role: "user", content: "REVIEW FEEDBACK..." });
  });

  test("restores tool call/result pairing in broken stored transcripts", () => {
    const call = (id: string) => ({
      id,
      type: "function" as const,
      function: { name: "shell", arguments: "{}" },
    });
    const out = buildTaskResumeMessages(
      [],
      [
        { role: "user", content: "prompt" },
        { role: "assistant", content: "", tool_calls: [call("a"), call("b"), call("c")] },
        { role: "tool", tool_call_id: "a", content: "A" },
        { role: "user", content: "image note" },
        { role: "tool", tool_call_id: "b", content: "B" },
      ],
      "retry",
    );

    expect(out.slice(2).map((m) => (m.role === "tool" ? m.tool_call_id : m.content))).toEqual([
      "a",
      "b",
      "c",
      "image note",
      "retry",
    ]);
    expect(out[4]?.content).toContain("no result was recorded");
  });
});
