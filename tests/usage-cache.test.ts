import { describe, expect, test } from "bun:test";
import { extractCachedInputTokens } from "../src/model/usageCache";

describe("extractCachedInputTokens", () => {
  test("returns the largest cached token field", () => {
    expect(
      extractCachedInputTokens({
        prompt_tokens_details: { cached_tokens: 11 },
        input_tokens_details: { cached_tokens: 7 },
        prompt_cache_hit_tokens: 5,
        cached_tokens: 3,
      }),
    ).toBe(11);
  });

  test("uses provider cache hits when the standard field is zero", () => {
    expect(
      extractCachedInputTokens({
        prompt_tokens_details: { cached_tokens: 0 },
        prompt_cache_hit_tokens: 5000,
      }),
    ).toBe(5000);
  });

  test("reads Responses input_tokens_details.cached_tokens", () => {
    expect(extractCachedInputTokens({ input_tokens_details: { cached_tokens: 9 } })).toBe(9);
  });

  test("reads DeepSeek prompt_cache_hit_tokens", () => {
    expect(extractCachedInputTokens({ prompt_cache_hit_tokens: 13 })).toBe(13);
  });

  test("reads top-level cached_tokens", () => {
    expect(extractCachedInputTokens({ cached_tokens: 17 })).toBe(17);
  });

  test("skips invalid values and returns the remaining maximum", () => {
    expect(
      extractCachedInputTokens({
        prompt_tokens_details: { cached_tokens: Number.NaN },
        input_tokens_details: { cached_tokens: -1 },
        prompt_cache_hit_tokens: Number.POSITIVE_INFINITY,
        cached_tokens: 4,
      }),
    ).toBe(4);
  });

  test("returns undefined when no cached token field is present", () => {
    expect(extractCachedInputTokens({})).toBeUndefined();
    expect(extractCachedInputTokens(undefined)).toBeUndefined();
    expect(extractCachedInputTokens(null)).toBeUndefined();
  });
});
