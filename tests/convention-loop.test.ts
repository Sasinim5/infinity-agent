import { describe, expect, test } from "bun:test";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../src/agent/loop";
import { normalizeConventionPathKey } from "../src/memory/conventions";
import type {
  ChatMessage,
  ChatOptions,
  CompleteResult,
  ModelPort,
  StreamEvent,
} from "../src/model/port";
import { ToolRegistry } from "../src/tools/registry";

type ScriptedToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

type ScriptedTurn = {
  content?: string;
  toolCalls?: ScriptedToolCall[];
};

class ScriptedModel implements ModelPort {
  readonly modelName = "scripted";
  readonly available = true;
  private index = 0;
  private readonly beforeTurn?: (turnIndex: number) => void;
  private readonly turns: ScriptedTurn[];

  constructor(turns: ScriptedTurn[], beforeTurn?: (turnIndex: number) => void) {
    this.turns = turns;
    this.beforeTurn = beforeTurn;
  }

  async *chat(_messages: ChatMessage[], _opts?: ChatOptions): AsyncIterable<StreamEvent> {
    this.beforeTurn?.(this.index);
    const turn = this.turns[this.index];
    this.index += 1;
    if (!turn) {
      yield { type: "content", text: "done" };
      yield { type: "done" };
      return;
    }
    for (const call of turn.toolCalls ?? []) {
      yield {
        type: "tool_call",
        id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.args),
      };
    }
    if (turn.content) {
      yield { type: "content", text: turn.content };
    }
    yield { type: "done" };
  }

  async complete(_messages: ChatMessage[], _opts?: ChatOptions): Promise<CompleteResult> {
    return { text: "" };
  }
}

function findToolMessage(messages: ChatMessage[], toolCallId: string): string {
  for (const message of messages) {
    if (message.role === "tool" && message.tool_call_id === toolCallId) {
      return message.content;
    }
  }
  return "";
}

describe("runAgentLoop convention settlement", () => {
  test("precondition rejection does not settle and first effective success settles once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-convention-loop-"));
    const filePath = join(dir, "a.ts");
    writeFileSync(filePath, "const value = 1;\n");
    const pathKey = normalizeConventionPathKey("a.ts", dir);
    const outcomes: Array<{ ids: number[]; ok: boolean }> = [];
    let successCount = 0;
    let failCount = 0;

    const tools = new ToolRegistry({
      cwd: dir,
      allowOutsideCwd: false,
      maxOutputChars: 4000,
      autoApprove: ["*"],
      search: { autoApprove: false },
      confirm: async () => "yes",
    } as never);

    const model = new ScriptedModel(
      [
        {
          toolCalls: [
            { id: "batch1-read", name: "read_file", args: { path: "a.ts" } },
            {
              id: "batch1-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 1;\n", new_string: "const value = 2;\n" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "batch2-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 2;\n", new_string: "const value = 3;\n" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "batch3-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 2;\n", new_string: "const value = 3;\n" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "batch4-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 3;\n", new_string: "const value = 4;\n" },
            },
          ],
        },
        { content: "done" },
      ],
      (turnIndex) => {
        if (turnIndex === 1) {
          writeFileSync(filePath, "const value = 2;\n// external change\n");
        }
        if (turnIndex === 2) {
          writeFileSync(filePath, "const value = 2;\n");
        }
        if (turnIndex === 3) {
          unlinkSync(filePath);
        }
      },
    );

    const result = await runAgentLoop({
      model,
      tools,
      baseMessages: [{ role: "user", content: "edit a.ts" }],
      maxSteps: 8,
      showReasoning: false,
      onContent: () => undefined,
      onReasoning: () => undefined,
      onToolTrace: () => undefined,
      onToolEvent: async () => undefined,
      conventions: {
        cwd: dir,
        lookup: ({ paths }) => {
          if (!paths.includes("a.ts")) {
            return [];
          }
          return [
            {
              id: 7,
              scope: "project",
              status: "proposed",
              content: "Preserve the constant declaration style.",
              appliesTo: ["ext:.ts"],
              hits: [{ pattern: "ext:.ts", kind: "ext", pathKey }],
              successCount: 0,
              failCount: 0,
            },
          ];
        },
        onOutcome: (ids, ok) => {
          outcomes.push({ ids: [...ids], ok });
          if (ids.includes(7)) {
            if (ok) {
              successCount += 1;
            } else {
              failCount += 1;
            }
          }
        },
      },
    });

    expect(successCount).toBe(1);
    expect(failCount).toBe(0);
    expect(outcomes).toEqual([{ ids: [7], ok: true }]);
    expect(findToolMessage(result.messages, "batch2-edit")).toContain(
      "error: file changed since you read it, re-read first",
    );
    expect(findToolMessage(result.messages, "batch4-edit")).toContain("error:");
  });

  test("first effective I/O failure settles once and later success does not change it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-convention-loop-"));
    const filePath = join(dir, "a.ts");
    writeFileSync(filePath, "const value = 1;\n");
    const pathKey = normalizeConventionPathKey("a.ts", dir);
    const outcomes: Array<{ ids: number[]; ok: boolean }> = [];
    let successCount = 0;
    let failCount = 0;

    const tools = new ToolRegistry({
      cwd: dir,
      allowOutsideCwd: false,
      maxOutputChars: 4000,
      autoApprove: ["*"],
      search: { autoApprove: false },
      confirm: async () => "yes",
    } as never);

    const model = new ScriptedModel(
      [
        {
          toolCalls: [
            { id: "batch1-read", name: "read_file", args: { path: "a.ts" } },
            {
              id: "batch1-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 1;\n", new_string: "const value = 2;\n" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "batch2-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 2;\n", new_string: "const value = 3;\n" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "batch3-edit",
              name: "edit_file",
              args: { path: "a.ts", old_string: "const value = 2;\n", new_string: "const value = 3;\n" },
            },
          ],
        },
        { content: "done" },
      ],
      (turnIndex) => {
        if (turnIndex === 1) {
          unlinkSync(filePath);
        }
        if (turnIndex === 2) {
          writeFileSync(filePath, "const value = 2;\n");
        }
      },
    );

    const result = await runAgentLoop({
      model,
      tools,
      baseMessages: [{ role: "user", content: "edit a.ts" }],
      maxSteps: 8,
      showReasoning: false,
      onContent: () => undefined,
      onReasoning: () => undefined,
      onToolTrace: () => undefined,
      onToolEvent: async () => undefined,
      conventions: {
        cwd: dir,
        lookup: ({ paths }) => {
          if (!paths.includes("a.ts")) {
            return [];
          }
          return [
            {
              id: 8,
              scope: "project",
              status: "proposed",
              content: "Preserve the constant declaration style.",
              appliesTo: ["ext:.ts"],
              hits: [{ pattern: "ext:.ts", kind: "ext", pathKey }],
              successCount: 0,
              failCount: 0,
            },
          ];
        },
        onOutcome: (ids, ok) => {
          outcomes.push({ ids: [...ids], ok });
          if (ids.includes(8)) {
            if (ok) {
              successCount += 1;
            } else {
              failCount += 1;
            }
          }
        },
      },
    });

    expect(successCount).toBe(0);
    expect(failCount).toBe(1);
    expect(outcomes).toEqual([{ ids: [8], ok: false }]);
    expect(findToolMessage(result.messages, "batch2-edit")).toContain("error:");
    expect(findToolMessage(result.messages, "batch3-edit")).not.toContain("error:");
  });
});
