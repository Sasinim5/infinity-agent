interface RawUsageWithCachedFields {
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  input_tokens_details?: {
    cached_tokens?: number;
  };
  prompt_cache_hit_tokens?: number;
  cached_tokens?: number;
}

function asNonNegativeFinite(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

export function extractCachedInputTokens(
  rawUsage: RawUsageWithCachedFields | null | undefined,
): number | undefined {
  if (!rawUsage) {
    return undefined;
  }
  const candidates = [
    rawUsage.prompt_tokens_details?.cached_tokens,
    rawUsage.input_tokens_details?.cached_tokens,
    rawUsage.prompt_cache_hit_tokens,
    rawUsage.cached_tokens,
  ];
  let best: number | undefined;
  for (const candidate of candidates) {
    const parsed = asNonNegativeFinite(candidate);
    if (typeof parsed === "number" && (best === undefined || parsed > best)) {
      best = parsed;
    }
  }
  return best;
}
