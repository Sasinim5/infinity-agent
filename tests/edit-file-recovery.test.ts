import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../src/agent/loop";
import type { ChatMessage, ModelPort, StreamEvent } from "../src/model/port";
import { describeClosestMatch } from "../src/tools/edit-match";
import { ToolRegistry } from "../src/tools/registry";

type Edit = { path: string; old: string; next: string };

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ia-edit-recovery-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function createTools(): ToolRegistry {
  return new ToolRegistry({
    cwd: dir,
    allowOutsideCwd: false,
    maxOutputChars: 8000,
    autoApprove: ["*"],
    search: { autoApprove: false },
    confirm: async () => "yes",
  } as never);
}

async function edit(path: string, old: string, next: string) {
  return createTools().run({
    id: "edit",
    name: "edit_file",
    arguments: JSON.stringify({ path, old_string: old, new_string: next }),
  });
}

/** Each inner array is one model step; returns tool outputs in call order. */
async function runSteps(steps: Edit[][]): Promise<{ outputs: string[]; trips: number }> {
  let index = 0;
  let trips = 0;
  const model: ModelPort = {
    modelName: "scripted",
    available: true,
    async *chat(): AsyncIterable<StreamEvent> {
      const step = steps[index];
      index += 1;
      for (const [i, item] of (step ?? []).entries()) {
        yield {
          type: "tool_call",
          id: `s${index}-${i}`,
          name: "edit_file",
          arguments: JSON.stringify({ path: item.path, old_string: item.old, new_string: item.next }),
        };
      }
      if (!step) {
        yield { type: "content", text: "done" };
      }
      yield { type: "done" };
    },
    async complete() {
      return { text: "" };
    },
  };
  const result = await runAgentLoop({
    model,
    tools: createTools(),
    baseMessages: [{ role: "user", content: "edit" }],
    maxSteps: 20,
    showReasoning: false,
    onContent: () => undefined,
    onReasoning: () => undefined,
    onToolTrace: () => undefined,
    onToolEvent: async () => undefined,
    onStreakTrip: () => {
      trips += 1;
    },
  });
  const outputs = result.messages
    .filter((message: ChatMessage) => message.role === "tool")
    .map((message) => String(message.content));
  return { outputs, trips };
}

describe("edit_file failed match", () => {
  test("shows the closest text, its line and the difference without editing", async () => {
    const source = 'func a():\n\tpass\n\ntest("does not show a success notice")\n';
    writeFileSync(join(dir, "a.gd"), source);
    const result = await edit("a.gd", 'test("does not show a purchase success notice")', "x");
    expect(result.ok).toBe(false);
    expect(result.output).toContain("found 0 matches");
    expect(result.output).toContain("line 4");
    expect(result.output).toContain('test("does not show a success notice")');
    expect(readFileSync(join(dir, "a.gd"), "utf8")).toBe(source);
  });

  test("makes an indentation difference visible", () => {
    const hint = describeClosestMatch(
      "func close():\n\t_notice_tween = null\n\treturn\n",
      "func close():\n\t\t_notice_tween = null\n",
    );
    expect(hint).toContain("First difference at line 2");
    expect(hint).toContain('file:       "\\t_notice_tween = null"');
    expect(hint).toContain('old_string: "\\t\\t_notice_tween = null"');
  });

  test("does not suggest unrelated text", async () => {
    writeFileSync(join(dir, "a.ts"), "const value = 1;\n");
    const result = await edit("a.ts", "function zebra(queue) {}", "x");
    expect(result.output).toContain("No similar text found");
    expect(describeClosestMatch("const value = 1;\n", "function zebra(queue) {}")).toBeNull();
  });

  test("rejects an empty old_string", async () => {
    writeFileSync(join(dir, "a.ts"), "abc\n");
    const result = await edit("a.ts", "", "x");
    expect(result.ok).toBe(false);
    expect(result.output).toContain("must not be empty");
  });
});

test("edit_file writes dollar patterns literally and keeps CRLF", async () => {
  writeFileSync(join(dir, "a.ts"), "before\r\nTARGET\r\nafter\r\n");
  const result = await edit("a.ts", "TARGET", "$& $$ $` $' $1");
  expect(result.ok).toBe(true);
  expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("before\r\n$& $$ $` $' $1\r\nafter\r\n");
});

describe("edit_file failure streak", () => {
  const bad = (path: string): Edit => ({ path, old: "missing text", next: "x" });

  test("many failures in one step count once and later edits still run", async () => {
    writeFileSync(join(dir, "a.ts"), "alpha\n");
    const { outputs, trips } = await runSteps([
      Array.from({ length: 7 }, () => bad("a.ts")),
      [{ path: "a.ts", old: "alpha", next: "beta" }],
    ]);
    expect(outputs.join("\n")).not.toContain("failure-streak");
    expect(trips).toBe(0);
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("beta\n");
  });

  test("blocks only the file that keeps failing across steps", async () => {
    writeFileSync(join(dir, "a.ts"), "alpha\n");
    writeFileSync(join(dir, "b.ts"), "alpha\n");
    const { outputs, trips } = await runSteps([
      [bad("a.ts")],
      [bad("./a.ts")],
      [bad("a.ts")],
      [bad("a.ts")],
      [bad("a.ts")],
      [
        { path: "a.ts", old: "alpha", next: "beta" },
        { path: "a.ts", old: "alpha", next: "beta" },
        { path: "b.ts", old: "alpha", next: "beta" },
      ],
    ]);
    expect(outputs[2]).toContain("Re-read the file now");
    expect(outputs[4]).toContain("reached the failure-streak limit");
    expect(outputs[5]).toContain("blocked by the failure-streak breaker");
    expect(outputs[6]).toContain("blocked by the failure-streak breaker");
    expect(trips).toBe(1);
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("alpha\n");
    expect(readFileSync(join(dir, "b.ts"), "utf8")).toBe("beta\n");
  });
});
