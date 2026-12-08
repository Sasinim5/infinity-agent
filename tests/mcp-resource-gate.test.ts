/** REVIEW IA-003 + IA-005: MCP write gating uses readOnlyHint and recursive
    path extraction; gated writes are snapshotted, read-only tools skip both. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../src/tools/registry";

function makeMcpRegistry(input: {
  readOnlyHint: boolean;
  gated: string[];
  snapshots: string[];
  calls: unknown[];
}) {
  const manager = {
    toolDefinitions: () => [
      {
        namespacedName: "mcp__srv__op",
        server: "srv",
        tool: "op",
        description: "op",
        inputSchema: { type: "object", properties: {} },
        readOnlyHint: input.readOnlyHint,
      },
    ],
    resolveTarget: () => ({ server: "srv", tool: "op" }),
    callTool: async (_target: unknown, args: unknown) => {
      input.calls.push(args);
      return { text: "ok", images: [] };
    },
    enforcementFor: () => null,
  };
  return new ToolRegistry({
    cwd: process.cwd(),
    allowOutsideCwd: false,
    maxOutputChars: 4000,
    autoApprove: ["*"],
    search: { autoApprove: false },
    confirm: async () => "yes",
    mcpManager: manager,
    writeGate: (abs: string) => input.gated.push(abs),
    onSnapshotFile: async (snap: { path: string }) => {
      input.snapshots.push(snap.path);
    },
  } as never);
}

describe("MCP resource declaration (IA-003/IA-005)", () => {
  test("nested path args are extracted and gated + snapshotted for write tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-mcp-"));
    const target = join(dir, "A.gd");
    writeFileSync(target, "x");
    const state = { readOnlyHint: false, gated: [] as string[], snapshots: [] as string[], calls: [] as unknown[] };
    const registry = makeMcpRegistry(state);
    registry.setTurnContext({
      sessionId: "s1",
      topicId: "t1",
      userMessageId: 1,
      sessionCwd: process.cwd(),
      userMessage: "x",
      userRememberIntent: false,
    });
    const result = await registry.run({
      id: "c1",
      name: "mcp__srv__op",
      arguments: JSON.stringify({ operation: { files: [{ target: "A.gd" }] } }),
    });
    expect(result.isError).toBe(false);
    expect(state.gated).toEqual([join(process.cwd(), "A.gd")]);
    expect(state.snapshots.length).toBe(1);
    expect(state.calls.length).toBe(1);
  });

  test("read-only tools skip gating and snapshots even with path args", async () => {
    const state = { readOnlyHint: true, gated: [] as string[], snapshots: [] as string[], calls: [] as unknown[] };
    const registry = makeMcpRegistry(state);
    const result = await registry.run({
      id: "c2",
      name: "mcp__srv__op",
      arguments: JSON.stringify({ path: "A.gd" }),
    });
    expect(result.isError).toBe(false);
    expect(state.gated).toEqual([]);
    expect(state.snapshots).toEqual([]);
    expect(state.calls.length).toBe(1);
  });
});
