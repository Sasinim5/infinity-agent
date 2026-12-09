import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { SearchConfig } from "../config";
import { estimateTokens } from "../util/tokens";
import { Context7Client } from "./context7";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebGroundingResult {
  block: string;
  resultCount: number;
  timedOut: boolean;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function stripTags(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function decodeDuckduckgoHref(href: string): string {
  if (!href.startsWith("/l/?")) {
    return href;
  }
  const query = href.slice(4);
  const params = new URLSearchParams(query);
  return params.get("uddg") ? decodeURIComponent(params.get("uddg") ?? "") : href;
}

function truncateChars(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  return `${value.slice(0, limit)}\n[truncated ${value.length - limit} chars]`;
}

function htmlToReadableText(html: string): string {
  let text = html;
  text = text.replace(/<script[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<nav[\s\S]*?<\/nav>/gi, " ");
  text = text.replace(/<footer[\s\S]*?<\/footer>/gi, " ");
  text = text.replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi, "\n## $1\n");
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1");
  text = text.replace(
    /<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
    "\n[$2]($1)\n",
  );
  text = stripTags(text);
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/** Cap for response bodies (web pages and search backend responses). */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

interface TimedResponse {
  response: Response;
  /** Disarm the timeout; call exactly once the body is consumed or discarded. */
  done: () => void;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  proxyURL?: string | null,
): Promise<TimedResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      ...(proxyURL ? { proxy: proxyURL } : {}),
      signal: controller.signal,
      redirect: init.redirect ?? "follow",
    });
    // The timeout stays armed while the body streams: aborting mid-read makes
    // the body's reader.read() reject, which fetchTextCapped propagates.
    return { response, done: () => clearTimeout(timeout) };
  } catch (error) {
    clearTimeout(timeout);
    throw error;
  }
}

/** Read at most maxBytes of the body, then disarm the fetch timeout. */
async function readBodyCapped(timed: TimedResponse, maxBytes: number): Promise<string> {
  try {
    return await fetchTextCapped(timed.response, maxBytes);
  } finally {
    timed.done();
  }
}

async function readJsonCapped(timed: TimedResponse, maxBytes: number): Promise<unknown> {
  const text = await readBodyCapped(timed, maxBytes);
  return text ? JSON.parse(text) : null;
}

async function fetchTextCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        break;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(
    chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function isBlockedIpv4(address: string): boolean {
  const parts = address.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return false;
}

function isBlockedIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    return isBlockedIpv4(address);
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized === "::1" || normalized === "::") {
      return true;
    }
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) {
      return isBlockedIpv4(mapped[1]);
    }
    const firstGroup = Number.parseInt(normalized.split(":")[0] || "0", 16);
    // fc00::/7 (unique local) and fe80::/10 (link-local)
    if ((firstGroup & 0xfe00) === 0xfc00 || (firstGroup & 0xffc0) === 0xfe80) {
      return true;
    }
    return false;
  }
  return true;
}

/** Lazily cached addresses of this machine's network interfaces. */
let localInterfaceIps: Set<string> | null = null;

function getLocalInterfaceIps(): Set<string> {
  if (!localInterfaceIps) {
    localInterfaceIps = new Set();
    for (const infos of Object.values(networkInterfaces())) {
      for (const info of infos ?? []) {
        // Strip any "%scope" suffix (link-local IPv6) before comparing.
        localInterfaceIps.add(info.address.toLowerCase().split("%")[0]);
      }
    }
  }
  return localInterfaceIps;
}

/**
 * True if the address belongs to this machine itself. Defense in depth for
 * SSRF: the local agent services bind loopback (already blocked above), but
 * this also stops a rebound DNS answer from reaching anything else listening
 * on this machine via its LAN/public IPs.
 */
function isLocalInterfaceIp(address: string): boolean {
  return getLocalInterfaceIps().has(address.toLowerCase().split("%")[0]);
}

export class WebClient {
  private readonly config: SearchConfig;
  private readonly maxOutputChars: number;
  private readonly onWebPageFetched: (url: string, text: string) => void;
  private readonly onWebSearchResults?: (results: SearchResult[]) => void;
  private readonly allowPrivateUrls: boolean;
  private readonly onWarning: (message: string) => void;

  constructor(options: {
    config: SearchConfig;
    maxOutputChars: number;
    onWebPageFetched?: (url: string, text: string) => void;
    onWebSearchResults?: (results: SearchResult[]) => void;
    allowPrivateUrls?: boolean;
    onWarning?: (message: string) => void;
  }) {
    this.config = options.config;
    this.maxOutputChars = options.maxOutputChars;
    this.onWebPageFetched = options.onWebPageFetched ?? (() => {});
    this.onWebSearchResults = options.onWebSearchResults;
    this.allowPrivateUrls = options.allowPrivateUrls === true;
    this.onWarning = options.onWarning ?? (() => {});
  }

  private notifySearchResults(results: SearchResult[]): void {
    if (results.length === 0 || !this.onWebSearchResults) {
      return;
    }
    try {
      this.onWebSearchResults(results);
    } catch {
      // kb seeding must never break search
    }
  }

  /**
   * Validate a URL before fetching it. Applied on EVERY hop (including the
   * initial one) because redirects are followed manually. Residual
   * limitation: Bun's fetch re-resolves DNS itself and offers no way to pin
   * the checked address, so a malicious DNS answer that flips between our
   * check and the actual connect (TOCTOU) could still reach a private
   * address — the window is small, and loopback/private/link-local ranges
   * plus this machine's own interface addresses are refused on every hop.
   */
  private async assertUrlAllowed(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`blocked url (invalid): ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`blocked url (unsupported protocol ${parsed.protocol}): ${url}`);
    }
    if (this.allowPrivateUrls) {
      return;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost")) {
      throw new Error(`blocked url (localhost): ${url}`);
    }
    if (isIP(host)) {
      if (isBlockedIp(host) || isLocalInterfaceIp(host)) {
        throw new Error(`blocked url (private/reserved address): ${url}`);
      }
      return;
    }
    let addresses: Array<{ address: string }>;
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new Error(`blocked url (dns resolution failed): ${url}`);
    }
    for (const entry of addresses) {
      if (isBlockedIp(entry.address) || isLocalInterfaceIp(entry.address)) {
        throw new Error(`blocked url (resolves to private/reserved address): ${url}`);
      }
    }
  }

  async webFetch(url: string): Promise<string> {
    let currentUrl = url;
    let response: Response | null = null;
    let finishBodyTimeout: (() => void) | null = null;
    for (let hop = 0; hop <= 5; hop += 1) {
      await this.assertUrlAllowed(currentUrl);
      const timed = await fetchWithTimeout(
        currentUrl,
        { method: "GET", redirect: "manual" },
        15_000,
        this.config.proxyURL,
      );
      const { response: res, done } = timed;
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        done();
        if (!location) {
          throw new Error(`fetch failed: ${res.status} redirect without location`);
        }
        if (hop === 5) {
          throw new Error("fetch failed: too many redirects");
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      response = res;
      finishBodyTimeout = done;
      break;
    }
    if (!response) {
      throw new Error("fetch failed: no response");
    }
    if (!response.ok) {
      finishBodyTimeout?.();
      throw new Error(`fetch failed: ${response.status} ${response.statusText}`);
    }
    let raw: string;
    try {
      raw = await fetchTextCapped(response, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("fetch timed out while reading the response body");
      }
      throw error;
    } finally {
      finishBodyTimeout?.();
    }
    const contentType = response.headers.get("content-type") ?? "";
    const body = contentType.includes("text/html") ? htmlToReadableText(raw) : raw;
    const truncated = truncateChars(body, this.maxOutputChars);
    this.onWebPageFetched(currentUrl, truncated);
    return truncated;
  }

  async webSearch(query: string, limit = 5): Promise<SearchResult[]> {
    try {
      const results = await this.webSearchPrimary(query, limit);
      this.notifySearchResults(results);
      return results;
    } catch (error) {
      if (this.config.fallbackBackend !== "context7") {
        throw error;
      }
      const client = new Context7Client({
        apiKey: process.env.CONTEXT7_API_KEY ?? null,
        proxyURL: this.config.proxyURL,
        timeoutMs: Math.max(this.config.timeoutMs, 15000),
      });
      const { libraryId, text } = await client.searchDocs(query);
      const fallbackResults = [
        {
          title: `[context7] ${libraryId}`,
          url: `https://context7.com${libraryId}`,
          snippet: text,
        },
      ];
      this.notifySearchResults(fallbackResults);
      return fallbackResults;
    }
  }

  private async webSearchPrimary(query: string, limit = 5): Promise<SearchResult[]> {
    if (this.config.backend === "off") {
      return [];
    }
    const cappedLimit = Math.max(1, Math.min(10, Math.floor(limit)));
    if (this.config.backend === "duckduckgo") {
      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const timed = await fetchWithTimeout(url, { method: "GET" }, this.config.timeoutMs, this.config.proxyURL);
      if (!timed.response.ok) {
        timed.done();
        throw new Error(`search failed: ${timed.response.status} ${timed.response.statusText}`);
      }
      const html = await readBodyCapped(timed, MAX_BODY_BYTES);
      const matches = [...html.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class="result__snippet"[^>]*>|<div[^>]*class="result__snippet"[^>]*>)([\s\S]*?)(?:<\/a>|<\/div>)/gi)];
      const results: SearchResult[] = [];
      for (const match of matches.slice(0, cappedLimit)) {
        results.push({
          title: stripTags(match[2] ?? ""),
          url: decodeDuckduckgoHref(match[1] ?? ""),
          snippet: stripTags(match[3] ?? ""),
        });
      }
      return results;
    }
    if (this.config.backend === "searxng") {
      const root = this.config.searxngURL.replace(/\/+$/, "");
      const url = `${root}/search?q=${encodeURIComponent(query)}&format=json`;
      const timed = await fetchWithTimeout(url, { method: "GET" }, this.config.timeoutMs, this.config.proxyURL);
      if (!timed.response.ok) {
        timed.done();
        throw new Error(`search failed: ${timed.response.status} ${timed.response.statusText}`);
      }
      const payload = (await readJsonCapped(timed, MAX_BODY_BYTES)) as {
        results?: Array<{ title?: string; url?: string; content?: string }>;
      };
      return (payload.results ?? []).slice(0, cappedLimit).map((row) => ({
        title: row.title ?? "",
        url: row.url ?? "",
        snippet: row.content ?? "",
      }));
    }
    if (this.config.backend === "brave") {
      const key = process.env.BRAVE_API_KEY;
      if (!key) {
        throw new Error("BRAVE_API_KEY is not set");
      }
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${cappedLimit}`;
      const timed = await fetchWithTimeout(
        url,
        {
          method: "GET",
          headers: {
            "X-Subscription-Token": key,
            accept: "application/json",
          },
        },
        this.config.timeoutMs,
        this.config.proxyURL,
      );
      if (!timed.response.ok) {
        timed.done();
        throw new Error(`search failed: ${timed.response.status} ${timed.response.statusText}`);
      }
      const payload = (await readJsonCapped(timed, MAX_BODY_BYTES)) as {
        web?: {
          results?: Array<{ title?: string; url?: string; description?: string }>;
        };
      };
      return (payload.web?.results ?? []).slice(0, cappedLimit).map((row) => ({
        title: row.title ?? "",
        url: row.url ?? "",
        snippet: row.description ?? "",
      }));
    }
    const key = process.env.TAVILY_API_KEY;
    if (!key) {
      throw new Error("TAVILY_API_KEY is not set");
    }
    const timed = await fetchWithTimeout(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          api_key: key,
          query,
          max_results: cappedLimit,
        }),
      },
      this.config.timeoutMs,
      this.config.proxyURL,
    );
    if (!timed.response.ok) {
      timed.done();
      throw new Error(`search failed: ${timed.response.status} ${timed.response.statusText}`);
    }
    const payload = (await readJsonCapped(timed, MAX_BODY_BYTES)) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
    };
    return (payload.results ?? []).slice(0, cappedLimit).map((row) => ({
      title: row.title ?? "",
      url: row.url ?? "",
      snippet: row.content ?? "",
    }));
  }

  async preRetrieveWebContext(userMessage: string, now: Date): Promise<WebGroundingResult> {
    if (!this.config.preRetrieval || this.config.backend === "off") {
      return { block: "", resultCount: 0, timedOut: false };
    }
    const trigger = shouldTriggerWebGrounding(userMessage);
    if (!trigger) {
      return { block: "", resultCount: 0, timedOut: false };
    }
    const rewritten = rewriteSearchQuery(userMessage);
    const run = async (): Promise<WebGroundingResult> => {
      const searchResults = await this.webSearch(rewritten, 3);
      if (searchResults.length === 0) {
        return { block: "", resultCount: 0, timedOut: false };
      }
      const pages = await Promise.all(
        searchResults.slice(0, 2).map(async (item) => {
          try {
            await this.assertUrlAllowed(item.url);
          } catch (error) {
            this.onWarning(
              `web pre-retrieval blocked url=${item.url} reason=${error instanceof Error ? error.message : String(error)}`,
            );
            return { url: item.url, text: "" };
          }
          try {
            const text = await this.webFetch(item.url);
            return { url: item.url, text: truncateChars(text, 3000) };
          } catch {
            return { url: item.url, text: "" };
          }
        }),
      );
      const blocks: string[] = [];
      blocks.push(
        `Web results (fetched ${now.toISOString().slice(0, 10)}), verify before relying:`,
      );
      for (const item of searchResults) {
        blocks.push(`- ${item.title}\n  ${item.url}\n  ${item.snippet}`);
      }
      for (const page of pages) {
        if (!page.text) {
          continue;
        }
        blocks.push(`\nSource: ${page.url}\n${page.text}`);
      }
      const merged = blocks.join("\n");
      const maxTokens = Math.max(200, this.config.injectTokenBudget);
      let out = merged;
      while (estimateTokens(out) > maxTokens && out.length > 200) {
        out = out.slice(0, Math.floor(out.length * 0.9));
      }
      return { block: out, resultCount: searchResults.length, timedOut: false };
    };
    const timeoutPromise = new Promise<WebGroundingResult>((resolve) => {
      setTimeout(
        () => resolve({ block: "", resultCount: 0, timedOut: true }),
        this.config.timeoutMs,
      );
    });
    // Pre-retrieval is best-effort grounding: a failure here (search backend
    // down, context7 error, oversized query) must NEVER kill the turn.
    try {
      return await Promise.race([run(), timeoutPromise]);
    } catch (error) {
      this.onWarning(
        `web pre-retrieval failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { block: "", resultCount: 0, timedOut: false };
    }
  }
}

/** Synthetic runtime messages (auto-continue, supervisor steers, inbox
    notifications) are not user questions — never ground them on the web. */
const SYNTHETIC_INPUT_PREFIXES = [
  "[system]",
  "[supervisor]",
  "[notifications]",
  "[context update]",
  "[watchdog]",
];

export function shouldTriggerWebGrounding(text: string): boolean {
  const lowered = text.toLowerCase().trimStart();
  if (SYNTHETIC_INPUT_PREFIXES.some((prefix) => lowered.startsWith(prefix))) {
    return false;
  }
  const patterns = [
    "最新",
    "现在",
    "目前",
    "当前版本",
    "今年",
    "2025",
    "2026",
    "latest",
    "current",
    "newest",
    "release",
    "price",
    "价格",
    "发布",
    "不对",
    "错了",
    "不是这样",
    "过时",
    "wrong",
    "outdated",
  ];
  return patterns.some((item) => lowered.includes(item.toLowerCase()));
}

function rewriteSearchQuery(query: string): string {
  const cleaned = query
    .replace(/\b(please|帮我|请问|可以|一下|谢谢|thx|thanks)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Cap the query: long multi-line inputs (e.g. pasted logs) blow past search
  // backends' URI limits (context7 414).
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
}

export function shellErrorLine(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^stdout:|^stderr:|^exit_code:/i.test(line));
  return lines[0] ?? null;
}

export function isToolErrorSearchTrigger(output: string): boolean {
  const exitMatch = output.match(/exit_code:\s*(-?\d+)/i);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : 0;
  if (!Number.isFinite(exitCode) || exitCode === 0) {
    return false;
  }
  const patterns = [
    /not found/i,
    /unknown option/i,
    /unrecognized/i,
    /deprecated/i,
    /ModuleNotFoundError/i,
    /Cannot find module/i,
    /command not found/i,
    /error TS\d+/i,
  ];
  return patterns.some((pattern) => pattern.test(output));
}
