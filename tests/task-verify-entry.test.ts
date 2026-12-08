/** REVIEW F-01: the task_verify tool ENTRY must accept every verdict the
    service layer supports (accept / revise / continue). */
import { describe, expect, test } from "bun:test";
import { ToolRegistry } from "../src/tools/registry";

function makeRegistry(spy: (id: number, verdict: string, feedback?: string) => string) {
  return new ToolRegistry({
    cwd: process.cwd(),
    allowOutsideCwd: false,
    maxOutputChars: 4000,
    autoApprove: [],
    search: { autoApprove: false },
    confirm: async () => "yes",
    onTaskVerify: spy,
  } as never);
}

async function callVerify(registry: ToolRegistry, verdict: string) {
  return registry.run({
    id: "call_1",
    name: "task_verify",
    arguments: JSON.stringify({ id: 7, verdict, feedback: "remaining work prompt" }),
  });
}

describe("task_verify tool entry (F-01)", () => {
  test("continue reaches the service callback", async () => {
    const seen: string[] = [];
    const registry = makeRegistry((_id, verdict) => {
      seen.push(verdict);
      return "ok";
    });
    const result = await callVerify(registry, "continue");
    expect(result.isError).toBe(false);
    expect(seen).toEqual(["continue"]);
  });

  test("accept and revise still pass", async () => {
    const seen: string[] = [];
    const registry = makeRegistry((_id, verdict) => {
      seen.push(verdict);
      return "ok";
    });
    await callVerify(registry, "accept");
    await callVerify(registry, "revise");
    expect(seen).toEqual(["accept", "revise"]);
  });

  test("invalid verdict is rejected before the service", async () => {
    let called = false;
    const registry = makeRegistry(() => {
      called = true;
      return "ok";
    });
    const result = await callVerify(registry, "maybe");
    expect(result.isError).toBe(true);
    expect(called).toBe(false);
  });
});
