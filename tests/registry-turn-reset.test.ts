/** REVIEW IA-R4-01: per-turn registry state must reset at turn boundaries. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../src/tools/registry";

const TURN_CTX = {
  sessionId: "s1",
  topicId: "t1",
  userMessageId: 1,
  sessionCwd: "",
  userMessage: "x",
  userRememberIntent: false,
};

describe("per-turn state reset (IA-R4-01)", () => {
  test("the same file is snapshotted once per turn, not once per registry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-snap-"));
    writeFileSync(join(dir, "a.txt"), "v1");
    const snapshots: string[] = [];
    const registry = new ToolRegistry({
      cwd: dir,
      allowOutsideCwd: false,
      maxOutputChars: 4000,
      autoApprove: ["*"],
      search: { autoApprove: false },
      confirm: async () => "yes",
      onSnapshotFile: async (snap: { path: string }) => {
        snapshots.push(snap.path);
      },
    } as never);
    const ctx = { ...TURN_CTX, sessionCwd: dir };

    // Turn 1: read + write the file (snapshot #1).
    registry.setTurnContext(ctx);
    await registry.run({ id: "r1", name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) });
    await registry.run({ id: "w1", name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "v2" }) });

    // Turn 2: same file again — must get its OWN snapshot (stale snapshotPaths
    // used to skip it, breaking turn 2's Undo).
    registry.setTurnContext(ctx);
    await registry.run({ id: "r2", name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) });
    await registry.run({ id: "w2", name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "v3" }) });

    expect(snapshots.length).toBe(2);
  });
});
