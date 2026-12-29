import { describe, expect, test } from "bun:test";
import {
  matchesAppliesTo,
  rankAndSelectConventions,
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
});

describe("rankAndSelectConventions", () => {
  test("ranks by scope, status, ratio, and specificity", () => {
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 1,
          scope: "user",
          status: "confirmed",
          content: "tool-level note",
          appliesTo: ["tool:shell"],
          successCount: 9,
          failCount: 1,
        },
        {
          id: 2,
          scope: "project",
          status: "confirmed",
          content: "ext note",
          appliesTo: ["ext:.ts"],
          successCount: 4,
          failCount: 1,
        },
        {
          id: 3,
          scope: "project",
          status: "proposed",
          content: "glob note",
          appliesTo: ["src/**"],
          successCount: 8,
          failCount: 0,
        },
      ],
      perInjectionTokenBudget: 10_000,
      perRunRemainingTokenBudget: 10_000,
    });
    expect(out.selected.map((x) => x.id)).toEqual([2, 3, 1]);
  });

  test("respects dedupe and token budgets", () => {
    const out = rankAndSelectConventions({
      candidates: [
        {
          id: 9,
          scope: "project",
          status: "confirmed",
          content: "a".repeat(200),
          appliesTo: ["src/**"],
          successCount: 1,
          failCount: 0,
        },
        {
          id: 10,
          scope: "project",
          status: "confirmed",
          content: "short",
          appliesTo: ["tool:edit_file"],
          successCount: 1,
          failCount: 0,
        },
      ],
      alreadyInjectedIds: new Set([9]),
      perInjectionTokenBudget: 50,
      perRunRemainingTokenBudget: 50,
    });
    expect(out.selected.map((x) => x.id)).toEqual([10]);
  });
});
