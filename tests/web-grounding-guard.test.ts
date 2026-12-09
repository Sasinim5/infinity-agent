/** Web pre-retrieval must never kill a turn and never fire on synthetic input. */
import { describe, expect, test } from "bun:test";
import { shouldTriggerWebGrounding } from "../src/tools/web";

describe("shouldTriggerWebGrounding synthetic-input guard", () => {
  test("system/supervisor/inbox messages never trigger", () => {
    expect(shouldTriggerWebGrounding("[System] Auto-continue (0/8 done): the goal is not finished — 8 todo items are still open: 最新版本")).toBe(false);
    expect(shouldTriggerWebGrounding("[Supervisor] Observations: the main agent stopped while 5 todos are open: 当前版本")).toBe(false);
    expect(shouldTriggerWebGrounding("[Notifications] task #3 finished: 最新")).toBe(false);
    expect(shouldTriggerWebGrounding("[CONTEXT UPDATE] 工作区已被修改：现在")).toBe(false);
    expect(shouldTriggerWebGrounding("[Watchdog] stalled: release")).toBe(false);
  });
  test("genuine user questions still trigger", () => {
    expect(shouldTriggerWebGrounding("Godot 最新版本是多少")).toBe(true);
    expect(shouldTriggerWebGrounding("what is the current stable release")).toBe(true);
  });
  test("plain messages do not trigger", () => {
    expect(shouldTriggerWebGrounding("把存档导出来")).toBe(false);
  });
});
