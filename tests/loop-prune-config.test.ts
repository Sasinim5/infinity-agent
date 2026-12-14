import { describe, expect, test } from "bun:test";
import { resolveLoopPruneConfig } from "../src/config";

describe("resolveLoopPruneConfig", () => {
  test("caps window-derived thresholds by fallback caps", () => {
    const config = resolveLoopPruneConfig({
      contextWindowTokens: 1_000_000,
      fallbackTriggerTokens: 100000,
      fallbackTargetTokens: 60000,
      keepRecentToolResults: 6,
    });
    expect(config.triggerTokens).toBe(100000);
    expect(config.targetTokens).toBe(60000);
    expect(config.keepRecentToolResults).toBe(6);
  });

  test("falls back when capped thresholds are not ordered", () => {
    const config = resolveLoopPruneConfig({
      contextWindowTokens: 100,
      fallbackTriggerTokens: 10,
      fallbackTargetTokens: 50,
      keepRecentToolResults: 4,
    });
    expect(config.triggerTokens).toBe(10);
    expect(config.targetTokens).toBe(50);
    expect(config.keepRecentToolResults).toBe(4);
  });
});
