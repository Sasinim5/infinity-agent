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

  test("different shell commands produce different targets", () => {
    const a = normalizeFailureTarget("shell", JSON.stringify({ command: "git status" }));
    const b = normalizeFailureTarget("shell", JSON.stringify({ command: "npm test" }));
    expect(a).toBe("git");
    expect(b).toBe("npm");
    expect(a).not.toBe(b);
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
    expect(one.target).toBe("python");
    expect(two.target).toBe("python");
    expect(one.signature).toContain("shell|python|");
    expect(two.signature).toContain("shell|python|");
    expect(one.normalizedError).toBe(two.normalizedError);
    expect(one.signature).toBe(two.signature);
  });
});

