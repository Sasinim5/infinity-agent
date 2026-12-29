import { describe, expect, test } from "bun:test";
import {
  matchAppliesTo,
  matchesAppliesTo,
  normalizeConventionPathKey,
  rankAndSelectConventions,
  sameAppliesToSet,
} from "../src/memory/conventions";

describe("matchesAppliesTo", () => {
  test("matches tool, ext, and glob patterns", () => {
    const cwd = "D:\\repo";
    expect(
      matchesAppliesTo(["tool:shell"], {
        toolName: "shell",
        paths: [],
        cwd,
      }),
    ).toBe(true);
    expect(
      matchesAppliesTo(["ext:.ts"], {
        toolName: "edit_file",
        paths: ["src\\agent\\loop.ts"],
        cwd,
      }),
    ).toBe(true);
    expect(matchesAppliesTo(["src/model/**"], {
      toolName: "read_file",
      paths: ["src/model/user/index.ts"],
      cwd,
    })).toBe(true);
  });

  test("returns false when no pattern applies", () => {
    expect(
      matchesAppliesTo(["tool:shell", "ext:.md"], {
        toolName: "read_file",
        paths: ["src/main.ts"],
        cwd: "D:\\repo",
      }),
    ).toBe(false);
  });

  test("supports zero-directory ** glob matching", () => {
    const cwd = "D:\\repo";
    expect(matchesAppliesTo(["**/*.ts"], { toolName: "read_file", paths: ["main.ts"], cwd })).toBe(true);
    expect(matchesAppliesTo(["**/*.ts"], { toolName: "read_file", paths: ["a/b/main.ts"], cwd })).toBe(true);
    expect(matchesAppliesTo(["src/**/*.ts"], { toolName: "read_file", paths: ["src/main.ts"], cwd })).toBe(true);
    expect(
      matchesAppliesTo(["src/**/*.ts"], { toolName: "read_file", paths: ["src/app/main.ts"], cwd }),
    ).toBe(true);
    expect(
      matchesAppliesTo(["src/*.ts"], { toolName: "read_file", paths: ["src/app/main.ts"], cwd }),
    ).toBe(false);
  });

  test("records hit-level matches only for matching paths", () => {
    const out = matchAppliesTo(["ext:.ts"], {
      toolName: "read_file",
      paths: ["src/a.ts", "src/b.md"],
      cwd: "D:\\repo",
    });
    expect(out.hits).toHaveLength(1);
    expect(out.hits[0]).toEqual({
      pattern: "ext:.ts",
      kind: "ext",
      pathKey: "src/a.ts",
    });
  });

  test("normalizes relative and absolute paths to the same key", () => {
    const cwd = "D:\\repo";
    const rel = normalizeConventionPathKey("src\\a.ts", cwd);
    const abs = normalizeConventionPathKey("D:\\repo\\src\\a.ts", cwd);
    expect(rel).toBe(abs);
  });
});

describe("sameAppliesToSet", () => {
  test("treats same patterns in different order as equal", () => {
    expect(sameAppliesToSet(["tool:Read_File", "ext:.TS"], ["ext:.ts", "tool:read_file"])).toBe(true);
  });

  test("rejects partial overlap and different kinds", () => {
    expect(sameAppliesToSet(["ext:.ts", "ext:.js"], ["ext:.ts"])).toBe(false);
    expect(sameAppliesToSet(["ext:.ts"], ["src/**/*.ts"])).toBe(false);
  });
});

describe("rankAndSelectConventions", () => {
  test("ranks confirmed before candidate (updated ordering)", () => {
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 1,
          scope: "user",
          status: "confirmed",
          content: "confirmed user note",
          appliesTo: ["tool:shell"],
          hits: [{ pattern: "tool:shell", kind: "tool", toolName: "shell" }],
          successCount: 9,
          failCount: 1,
        },
        {
          id: 2,
          scope: "project",
          status: "proposed",
          content: "candidate project note",
          appliesTo: ["ext:.ts"],
          hits: [{ pattern: "ext:.ts", kind: "ext", pathKey: "src/a.ts" }],
          successCount: 4,
          failCount: 1,
        },
      ],
      perInjectionTokenBudget: 10_000,
      perRunRemainingTokenBudget: 10_000,
    });
    expect(out.selected.map((x) => x.id)).toEqual([1, 2]);
  });

  test("respects candidate sub-budget and dedupe", () => {
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 9,
          scope: "user",
          status: "proposed",
          content: "a".repeat(1000),
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 10,
          scope: "project",
          status: "proposed",
          content: "b".repeat(1000),
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 11,
          scope: "project",
          status: "confirmed",
          content: "confirmed",
          appliesTo: ["ext:.ts"],
          hits: [{ pattern: "ext:.ts", kind: "ext", pathKey: "src/a.ts" }],
          successCount: 0,
          failCount: 0,
        },
      ],
      alreadyInjectedIds: new Set([10]),
      perInjectionTokenBudget: 10_000,
      perRunRemainingTokenBudget: 10_000,
    });
    expect(out.selected.map((x) => x.id)).toEqual([11, 9]);
  });

  test("skips over-budget item and keeps later small item", () => {
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 20,
          scope: "project",
          status: "confirmed",
          content: "x".repeat(800),
          appliesTo: ["src/**"],
          hits: [{ pattern: "src/**", kind: "glob", pathKey: "src/a.ts" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 21,
          scope: "project",
          status: "confirmed",
          content: "small",
          appliesTo: ["tool:edit_file"],
          hits: [{ pattern: "tool:edit_file", kind: "tool", toolName: "edit_file" }],
          successCount: 0,
          failCount: 0,
        },
      ],
      perInjectionTokenBudget: 40,
      perRunRemainingTokenBudget: 40,
    });
    expect(out.selected.map((x) => x.id)).toEqual([21]);
  });
});
