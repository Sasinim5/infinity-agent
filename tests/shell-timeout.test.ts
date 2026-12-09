import { describe, expect, test } from "bun:test";
import { clampShellTimeoutSec } from "../src/tools/shell";

describe("clampShellTimeoutSec", () => {
  test("uses default for undefined", () => {
    expect(clampShellTimeoutSec(undefined)).toBe(120);
  });

  test("clamps to supported bounds", () => {
    expect(clampShellTimeoutSec(-10)).toBe(1);
    expect(clampShellTimeoutSec(0)).toBe(1);
    expect(clampShellTimeoutSec(1)).toBe(1);
    expect(clampShellTimeoutSec(600)).toBe(600);
    expect(clampShellTimeoutSec(7200)).toBe(7200);
    expect(clampShellTimeoutSec(9999)).toBe(7200);
  });
});
