import { describe, expect, test } from "bun:test";
import {
  isNoteDelivered,
  shouldSettleConvention,
} from "../src/agent/loop";
import {
  matchAppliesTo,
  matchesAppliesTo,
  normalizeConventionPathKey,
  parseAppliesToPattern,
  renderConventionNoteLine,
  rankAndSelectConventions,
  sameAppliesToSet,
} from "../src/memory/conventions";
import { mergeMemorySearchResults } from "../src/tools/registry";
import { estimateTokens } from "../src/util/tokens";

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
    expect(
      matchesAppliesTo(["src/model/**"], {
        toolName: "read_file",
        paths: ["src/model/user/index.ts"],
        cwd,
      }),
    ).toBe(true);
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

  test("keeps project globs workspace-bounded", () => {
    const cwd = "D:\\repoA";
    expect(
      matchesAppliesTo(["**/*.ts"], {
        toolName: "read_file",
        paths: ["..\\repoB\\src\\main.ts", "E:\\repoB\\src\\main.ts"],
        cwd,
        scope: "project",
      }),
    ).toBe(false);
  });

  test("global ext can match outside workspace but project ext cannot", () => {
    const cwd = "D:\\repoA";
    expect(
      matchesAppliesTo(["ext:.ts"], {
        toolName: "read_file",
        paths: ["..\\repoB\\src\\main.ts"],
        cwd,
        scope: "user",
      }),
    ).toBe(true);
    expect(
      matchesAppliesTo(["ext:.ts"], {
        toolName: "read_file",
        paths: ["..\\repoB\\src\\main.ts"],
        cwd,
        scope: "project",
      }),
    ).toBe(false);
  });

  test("matches tool and ext values case-insensitively on every platform", () => {
    const cwd = "D:\\repo";
    expect(
      matchesAppliesTo(["ext:.TS"], {
        toolName: "read_file",
        paths: ["main.ts"],
        cwd,
      }),
    ).toBe(true);
    expect(
      matchesAppliesTo(["ext:.TS"], {
        toolName: "read_file",
        paths: ["main.TS"],
        cwd,
      }),
    ).toBe(true);
    expect(
      matchesAppliesTo(["tool:MyTool"], {
        toolName: "mytool",
        paths: [],
        cwd,
      }),
    ).toBe(true);
  });
});

describe("pattern parser and comparison", () => {
  test("canonicalizes tool/ext prefixes case-insensitively", () => {
    expect(parseAppliesToPattern("TOOL:shell")).toEqual({ kind: "tool", name: "shell" });
    expect(parseAppliesToPattern("EXT:.ts")).toEqual({ kind: "ext", ext: ".ts" });
    expect(parseAppliesToPattern("Ext:.TS")).toEqual({ kind: "ext", ext: ".ts" });
  });

  test("rejects invalid absolute or traversal globs", () => {
    expect(parseAppliesToPattern("../x/**")).toBeNull();
    expect(parseAppliesToPattern("C:/x/**")).toBeNull();
    expect(parseAppliesToPattern("/x/**")).toBeNull();
  });

  test("compares applies_to by canonical forms", () => {
    expect(sameAppliesToSet(["tool:Read_File", "Ext:.TS"], ["ext:.ts", "TOOL:read_file"])).toBe(true);
    expect(sameAppliesToSet(["ext:.ts"], ["../x/**"])).toBe(false);
  });

  test("does not treat subset as same applies_to set", () => {
    expect(sameAppliesToSet(["ext:.ts", "ext:.js"], ["ext:.ts"])).toBe(false);
  });

  test("does not treat ext and glob as the same set", () => {
    expect(sameAppliesToSet(["ext:.ts"], ["src/**/*.ts"])).toBe(false);
  });
});

describe("rankAndSelectConventions", () => {
  const headerCost = estimateTokens(
    "[Experience notes for this file/tool - auto-injected from memory, not tool output]\n\n",
  );

  test("ranks confirmed before candidate", () => {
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
      headerTokenCost: headerCost,
    });
    expect(out.selected.map((x) => x.id)).toEqual([1, 2]);
  });

  test("limits candidates with the 500-token sub-budget", () => {
    const long = "x".repeat(660);
    const perInjectionTokenBudget = 10_000;
    const perRunRemainingTokenBudget = 10_000;
    const candidateLine = (id: number, suffix: string) =>
      estimateTokens(`${renderConventionNoteLine({ id, status: "proposed", content: `${long}${suffix}` })}\n`);
    const twoLineCost = candidateLine(32, "c") + candidateLine(31, "b");
    const threeLineCost = twoLineCost + candidateLine(30, "a");
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 30,
          scope: "project",
          status: "proposed",
          content: `${long}a`,
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 31,
          scope: "project",
          status: "proposed",
          content: `${long}b`,
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 32,
          scope: "project",
          status: "proposed",
          content: `${long}c`,
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
      ],
      perInjectionTokenBudget,
      perRunRemainingTokenBudget,
      headerTokenCost: headerCost,
    });
    expect(twoLineCost).toBeLessThanOrEqual(500);
    expect(threeLineCost).toBeGreaterThan(500);
    expect(perInjectionTokenBudget - headerCost).toBeGreaterThanOrEqual(threeLineCost);
    expect(perRunRemainingTokenBudget - headerCost).toBeGreaterThanOrEqual(threeLineCost);
    expect(out.selected.map((x) => x.id)).toEqual([32, 31]);
  });

  test("skips over-budget item, still takes later small item, header counted once", () => {
    const largeLineTokens = estimateTokens(`- (confirmed) ${"x".repeat(780)} [#40]\n`);
    const smallLineTokens = estimateTokens("- (confirmed) small [#41]\n");
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 40,
          scope: "project",
          status: "confirmed",
          content: "x".repeat(780),
          appliesTo: ["src/**"],
          hits: [{ pattern: "src/**", kind: "glob", pathKey: "src/a.ts" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 41,
          scope: "project",
          status: "confirmed",
          content: "small",
          appliesTo: ["tool:edit_file"],
          hits: [{ pattern: "tool:edit_file", kind: "tool", toolName: "edit_file" }],
          successCount: 0,
          failCount: 0,
        },
      ],
      perInjectionTokenBudget: headerCost + smallLineTokens,
      perRunRemainingTokenBudget: headerCost + smallLineTokens,
      headerTokenCost: headerCost,
    });
    expect(largeLineTokens).toBeGreaterThan(headerCost + smallLineTokens);
    expect(out.selected.map((x) => x.id)).toEqual([41]);
    expect(out.usedTokens).toBe(headerCost + smallLineTokens);
  });

  test("dedupes already-injected ids and returns remaining candidates", () => {
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 50,
          scope: "project",
          status: "confirmed",
          content: "highest priority",
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
        {
          id: 49,
          scope: "project",
          status: "confirmed",
          content: "next item",
          appliesTo: ["tool:read_file"],
          hits: [{ pattern: "tool:read_file", kind: "tool", toolName: "read_file" }],
          successCount: 0,
          failCount: 0,
        },
      ],
      alreadyInjectedIds: new Set([50]),
      perInjectionTokenBudget: 10_000,
      perRunRemainingTokenBudget: 10_000,
      headerTokenCost: headerCost,
    });
    expect(out.selected.map((x) => x.id)).toEqual([49]);
  });
});

describe("convention settlement helpers", () => {
  test("non-executed call does not settle and keeps record", () => {
    const records = [
      {
        factId: 1,
        pathKeys: new Set<string>(["src/a.ts"]),
        toolNames: new Set<string>(["edit_file"]),
      },
    ];
    const remaining = records.filter((record) => {
      const settle = shouldSettleConvention(record, {
        toolName: "edit_file",
        normalizedToolName: "edit_file",
        touchedPathKeys: new Set(["src/a.ts"]),
        executed: false,
      });
      return !settle;
    });
    expect(remaining).toHaveLength(1);
  });

  test("mcp read does not settle path records but settles tool records", () => {
    const pathRecord = {
      factId: 2,
      pathKeys: new Set<string>(["src/a.ts"]),
      toolNames: new Set<string>(),
    };
    const toolRecord = {
      factId: 3,
      pathKeys: new Set<string>(),
      toolNames: new Set<string>(["mcp__repo__read"]),
    };
    expect(
      shouldSettleConvention(pathRecord, {
        toolName: "mcp__repo__read",
        normalizedToolName: "mcp__repo__read",
        touchedPathKeys: new Set(["src/a.ts"]),
        executed: true,
      }),
    ).toBe(false);
    expect(
      shouldSettleConvention(toolRecord, {
        toolName: "mcp__repo__read",
        normalizedToolName: "mcp__repo__read",
        touchedPathKeys: new Set(["src/a.ts"]),
        executed: true,
      }),
    ).toBe(true);
  });

  test("edit_file executed failure still settles once", () => {
    const record = {
      factId: 4,
      pathKeys: new Set<string>(["src/a.ts"]),
      toolNames: new Set<string>(),
    };
    expect(
      shouldSettleConvention(record, {
        toolName: "edit_file",
        normalizedToolName: "edit_file",
        touchedPathKeys: new Set(["src/a.ts"]),
        executed: true,
      }),
    ).toBe(true);
  });

  test("partial truncated note line is not considered delivered", () => {
    expect(isNoteDelivered("- (confirmed) keep semicolons [#7]", "- (confirmed) keep semicolons [#7]")).toBe(
      true,
    );
    expect(
      isNoteDelivered("- (confirmed) keep semicolons [#7", "- (confirmed) keep semicolons [#7]"),
    ).toBe(false);
  });
});

describe("memory_search merge allocation", () => {
  const build = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

  test("uses floor(limit/2) reservation with backfill", () => {
    expect(mergeMemorySearchResults(8, build("o", 8), build("c", 8))).toHaveLength(8);
    expect(mergeMemorySearchResults(8, build("o", 8), build("c", 8)).filter((x) => x.startsWith("o"))).toHaveLength(4);
    expect(mergeMemorySearchResults(8, build("o", 8), build("c", 8)).filter((x) => x.startsWith("c"))).toHaveLength(4);

    expect(mergeMemorySearchResults(8, build("o", 1), build("c", 8)).filter((x) => x.startsWith("o"))).toHaveLength(1);
    expect(mergeMemorySearchResults(8, build("o", 1), build("c", 8)).filter((x) => x.startsWith("c"))).toHaveLength(7);

    expect(mergeMemorySearchResults(5, build("o", 5), build("c", 5)).filter((x) => x.startsWith("o"))).toHaveLength(3);
    expect(mergeMemorySearchResults(5, build("o", 5), build("c", 5)).filter((x) => x.startsWith("c"))).toHaveLength(2);

    expect(mergeMemorySearchResults(1, build("o", 1), build("c", 1))).toEqual(["o0"]);
  });

  test("handles single-list cases", () => {
    expect(mergeMemorySearchResults(3, build("o", 5), [])).toEqual(["o0", "o1", "o2"]);
    expect(mergeMemorySearchResults(3, [], build("c", 5))).toEqual(["c0", "c1", "c2"]);
  });
});
