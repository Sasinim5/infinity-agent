/**
 * Per-provider quota/balance fetchers, normalized for the topbar quota chip.
 * Each fetcher is best-effort: errors return null (chip hides that provider).
 */

export interface ProviderQuota {
  provider: string;
  kind: "requests" | "balance";
  /** Compact chip text, e.g. "670/1500" or "¥10.33". */
  label: string;
  remaining?: number;
  limit?: number;
  percentRemaining?: number;
  resetAt?: string | null;
  /** Extra lines for the popover. */
  detail: string[];
  /** True when the quota is nearly exhausted (<10% remaining). */
  low: boolean;
}

const TIMEOUT_MS = 10000;

async function getJson(
  url: string,
  key: string,
  proxyURL: string | null,
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: controller.signal,
      ...(proxyURL ? { proxy: proxyURL } : {}),
    });
    if (!resp.ok) {
      return null;
    }
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function num(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : null;
}

async function copilotQuota(key: string, proxyURL: string | null): Promise<Omit<ProviderQuota, "provider"> | null> {
  const data = await getJson("https://api.github.com/copilot_internal/user", key, proxyURL);
  if (!data) return null;
  const snapshots = data.quota_snapshots as Record<string, Record<string, unknown>> | undefined;
  const premium = snapshots?.premium_interactions;
  const resetAt = typeof data.quota_reset_date === "string" ? data.quota_reset_date : null;
  if (premium && premium.unlimited !== true) {
    const remaining = num(premium.remaining) ?? num(premium.quota_remaining);
    const entitlement = num(premium.entitlement);
    const percent = num(premium.percent_remaining);
    if (remaining === null) return null;
    const usedPercent =
      percent !== null
        ? 100 - percent
        : entitlement
          ? ((entitlement - remaining) / entitlement) * 100
          : null;
    return {
      kind: "requests",
      label: usedPercent !== null ? `${Math.round(usedPercent)}%` : `${remaining}`,
      remaining,
      limit: entitlement ?? undefined,
      percentRemaining: percent ?? undefined,
      resetAt,
      detail: [
        `premium requests: ${remaining}${entitlement ? ` / ${entitlement}` : ""} remaining`,
        percent !== null ? `${percent}% remaining` : "",
        resetAt ? `resets ${resetAt}` : "",
      ].filter(Boolean),
      low: percent !== null ? percent < 10 : entitlement ? remaining / entitlement < 0.1 : false,
    };
  }
  // Free/limited plans: limited_user_quotas on the token endpoint — not fetched
  // here (token exchange is a separate call); report plan without numbers.
  return {
    kind: "requests",
    label: String(data.copilot_plan ?? "copilot"),
    resetAt,
    detail: [`plan: ${String(data.copilot_plan ?? "unknown")}`, "no metered premium quota reported"],
    low: false,
  };
}

async function kimiQuota(key: string, proxyURL: string | null): Promise<Omit<ProviderQuota, "provider"> | null> {
  const data = await getJson("https://api.kimi.com/coding/v1/usages", key, proxyURL);
  if (!data) return null;
  const parts: string[] = [];
  const detail: string[] = [];
  let minRemainingRatio = 1;
  let effReset: string | null = null;
  const pushWindow = (name: string, usedRatio: number, reset: string | null) => {
    const usedPct = Math.round(usedRatio * 100);
    parts.push(`${usedPct}%`);
    detail.push(
      `${name}: ${usedPct}% used${reset ? `, resets ${reset.slice(0, 16).replace("T", " ")}` : ""}`,
    );
    minRemainingRatio = Math.min(minRemainingRatio, Math.max(0, 1 - usedRatio));
    if (!effReset && reset) effReset = reset;
  };

  // New response shape: usages: { limit_5h: {used_ratio, reset_time},
  // limit_month_code, limit_month_total, ... } — every entry is a constraining
  // window; show them all (a full 5h window is useless when the month is spent).
  const usages = data.usages as
    | Record<string, { used_ratio?: number; reset_time?: string }>
    | undefined;
  if (usages && typeof usages === "object") {
    const names: Record<string, string> = {
      limit_5h: "5h window",
      limit_week: "weekly",
      limit_week_total: "weekly",
      limit_month_code: "monthly",
      limit_month_total: "monthly",
    };
    const prefer = ["limit_5h", "limit_week", "limit_week_total", "limit_month_code", "limit_month_total"];
    const handled = new Set<string>();
    for (const k of prefer) {
      const w = usages[k];
      if (!w || typeof w.used_ratio !== "number") continue;
      // month_total duplicates month_code when nearly identical — show one.
      if (
        k === "limit_month_total" &&
        typeof usages.limit_month_code?.used_ratio === "number" &&
        Math.abs(usages.limit_month_code.used_ratio - w.used_ratio) < 0.02
      ) {
        handled.add(k); // mark handled so the catch-all loop below skips it too
        continue;
      }
      pushWindow(names[k] ?? k, w.used_ratio, typeof w.reset_time === "string" ? w.reset_time : null);
      handled.add(k);
    }
    for (const [k, w] of Object.entries(usages)) {
      if (handled.has(k) || !w || typeof w.used_ratio !== "number") continue;
      pushWindow(names[k] ?? k, w.used_ratio, typeof w.reset_time === "string" ? w.reset_time : null);
    }
  }

  // Old response shape fallback: usage {limit, used, remaining} + limits[] windows.
  if (parts.length === 0) {
    const usage = data.usage as Record<string, unknown> | undefined;
    const weeklyLimit = num(usage?.limit);
    const weeklyUsed = num(usage?.used);
    const weeklyRemaining = num(usage?.remaining);
    const weeklyReset = typeof usage?.resetTime === "string" ? usage.resetTime : null;
    const windows = (Array.isArray(data.limits) ? (data.limits as Array<Record<string, unknown>>) : [])
      .map((w) => {
        const win = w.window as Record<string, unknown> | undefined;
        const det = w.detail as Record<string, unknown> | undefined;
        const durationMin =
          num(win?.duration) !== null && String(win?.timeUnit).includes("HOUR")
            ? (num(win?.duration) ?? 0) * 60
            : num(win?.duration) ?? 0;
        return {
          durationMin,
          limit: num(det?.limit),
          remaining: num(det?.remaining),
          reset: typeof det?.resetTime === "string" ? det.resetTime : null,
        };
      })
      .filter((w) => w.limit !== null && w.remaining !== null)
      .sort((a, b) => a.durationMin - b.durationMin);
    const win = windows[0] ?? null;
    if (win && win.limit !== null && win.remaining !== null) {
      pushWindow(`${Math.round(win.durationMin / 60)}h window`, (win.limit - win.remaining) / win.limit, win.reset);
    }
    if (weeklyLimit !== null && weeklyRemaining !== null) {
      pushWindow(`weekly (${weeklyUsed ?? "?"}/${weeklyLimit})`, (weeklyLimit - weeklyRemaining) / weeklyLimit, weeklyReset);
    }
  }

  if (parts.length === 0) return null;
  return {
    kind: "requests",
    label: parts.join("/"),
    percentRemaining: minRemainingRatio * 100,
    resetAt: effReset,
    detail,
    low: minRemainingRatio < 0.1,
  };
}

async function deepseekQuota(key: string, proxyURL: string | null): Promise<Omit<ProviderQuota, "provider"> | null> {
  const data = await getJson("https://api.deepseek.com/user/balance", key, proxyURL);
  if (!data) return null;
  const infos = Array.isArray(data.balance_infos) ? (data.balance_infos as Array<Record<string, unknown>>) : [];
  const first = infos[0];
  if (!first) return null;
  const balance = num(first.total_balance);
  const currency = typeof first.currency === "string" ? first.currency : "CNY";
  if (balance === null) return null;
  const symbol = currency === "CNY" ? "¥" : currency === "USD" ? "$" : `${currency} `;
  return {
    kind: "balance",
    label: `${symbol}${balance.toFixed(2)}`,
    remaining: balance,
    detail: [`balance: ${symbol}${balance.toFixed(2)} ${currency}`],
    low: balance < 5,
  };
}

async function moonshotQuota(
  key: string,
  proxyURL: string | null,
  baseURL: string,
): Promise<Omit<ProviderQuota, "provider"> | null> {
  const data = await getJson(`${baseURL}/users/me/balance`, key, proxyURL);
  if (!data) return null;
  const balance = num((data.data as Record<string, unknown> | undefined)?.available_balance ?? data.available_balance);
  if (balance === null) return null;
  return {
    kind: "balance",
    label: `¥${balance.toFixed(2)}`,
    remaining: balance,
    detail: [`balance: ¥${balance.toFixed(2)}`],
    low: balance < 5,
  };
}

/** Providers with a known quota endpoint; value builds the fetcher from the key. */
export async function fetchProviderQuota(
  providerId: string,
  apiKey: string,
  proxyURL: string | null,
): Promise<ProviderQuota | null> {
  let result: Omit<ProviderQuota, "provider"> | null = null;
  if (providerId === "github-copilot") {
    result = await copilotQuota(apiKey, proxyURL);
  } else if (providerId === "kimi-code-plan-cn" || providerId === "kimi-code-cn") {
    result = await kimiQuota(apiKey, null); // CN service: direct
  } else if (providerId === "kimi-code-global") {
    result = await kimiQuota(apiKey, proxyURL);
  } else if (providerId === "deepseek") {
    result = await deepseekQuota(apiKey, null);
  } else if (providerId === "moonshot-cn") {
    result = await moonshotQuota(apiKey, null, "https://api.moonshot.cn/v1");
  } else if (providerId === "moonshot") {
    result = await moonshotQuota(apiKey, proxyURL, "https://api.moonshot.ai/v1");
  }
  return result ? { provider: providerId, ...result } : null;
}
