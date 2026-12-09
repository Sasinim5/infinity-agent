import { describe, expect, test } from "bun:test";
import {
  buildFailureSignature,
  normalizeFailureError,
  normalizeFailureTarget,
} from "../src/memory/failureSignature";

describe("failure signature normalization", () => {
  test("normalizes paths, numbers, hex and quotes in error text", () => {
    const normalized = normalizeFailureError(
      `Error at C:\\work\\repo\\src\\file.ts:123 "ID=0x9A7F" retry 42 /tmp/run/17`,
    );
    expect(normalized).toContain("<path>");
    expect(normalized).toContain("<hex>");
    expect(normalized).toContain("<num>");
    expect(normalized).not.toContain("C:\\work");
    expect(normalized).not.toContain("\"");
  });

  test("different shell subcommands produce different targets", () => {
    const a = normalizeFailureTarget("shell", JSON.stringify({ command: "git status" }));
    const b = normalizeFailureTarget("shell", JSON.stringify({ command: "npm test" }));
    const c = normalizeFailureTarget("shell", JSON.stringify({ command: "npm install" }));
    expect(a).toBe("git status");
    expect(b).toBe("npm test");
    expect(c).toBe("npm install");
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
  });

  test("same command and error produce same signature", () => {
    const one = buildFailureSignature({
      toolName: "shell",
      argsText: JSON.stringify({ command: "python run.py" }),
      lastError: "C:\\repo\\run.py line 55 failed with code 500",
    });
    const two = buildFailureSignature({
      toolName: "shell",
      argsText: JSON.stringify({ command: "python run.py --retry" }),
      lastError: "D:\\repo\\run.py line 99 failed with code 404",
    });
    expect(one.target).toBe("python run.py");
    expect(two.target).toBe("python run.py");
    expect(one.signature).toContain("shell|python run.py|");
    expect(two.signature).toContain("shell|python run.py|");
    expect(one.normalizedError).toBe(two.normalizedError);
    expect(one.signature).toBe(two.signature);
  });

  test("run/exec/x include one more command token", () => {
    const bunRun = normalizeFailureTarget("shell", JSON.stringify({ command: "bun run build --watch" }));
    const npmRun = normalizeFailureTarget("shell", JSON.stringify({ command: "npm run test" }));
    const pnpmExec = normalizeFailureTarget("shell", JSON.stringify({ command: "pnpm exec vitest -u" }));
    expect(bunRun).toBe("bun run build");
    expect(npmRun).toBe("npm run test");
    expect(pnpmExec).toBe("pnpm exec vitest");
  });
});

