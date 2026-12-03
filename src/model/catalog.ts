import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelCapabilityConfig, ProviderType } from "./presets";

interface CatalogModelEntry extends ModelCapabilityConfig {
  name?: string;
}

export interface CatalogProviderEntry {
  id: string;
  name: string;
  type: ProviderType;
  baseURL: string;
  env: string[];
  models: Record<string, CatalogModelEntry>;
}

export interface CatalogSnapshot {
  fetchedAt: string;
  providers: Record<string, CatalogProviderEntry>;
}

export interface CatalogStats {
  providers: number;
  models: number;
}

export interface CatalogRefreshResult {
  snapshot: CatalogSnapshot;
  stats: CatalogStats;
}

interface CacheFileShape {
  fetchedAt?: unknown;
  providers?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

function parseBaseURL(rawProvider: Record<string, unknown>, providerId: string): string | null {
  const api = rawProvider.api;
  if (providerId === "openai") {
    if (typeof api === "string" && api.trim().length > 0) {
      return api.trim();
    }
    if (isObject(api)) {
      for (const key of ["baseURL", "baseUrl", "url"] as const) {
        const value = api[key];
        if (typeof value === "string" && value.trim().length > 0) {
          return value.trim();
        }
      }
    }
    return "https://api.openai.com/v1";
  }
  if (typeof api === "string" && api.trim().length > 0) {
    return api.trim();
  }
  if (isObject(api)) {
    for (const key of ["baseURL", "baseUrl", "url"] as const) {
      const value = api[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return null;
}

function parseProviderType(rawProvider: Record<string, unknown>): ProviderType {
  const npm = rawProvider.npm;
  if (Array.isArray(npm)) {
    for (const entry of npm) {
      if (typeof entry === "string" && entry.toLowerCase().includes("anthropic")) {
        return "anthropic";
      }
    }
  }
  if (typeof npm === "string" && npm.toLowerCase().includes("anthropic")) {
    return "anthropic";
  }
  return "openai-compatible";
}

function parseEnvList(rawProvider: Record<string, unknown>): string[] {
  if (!Array.isArray(rawProvider.env)) {
    return [];
  }
  return rawProvider.env.filter((value): value is string => typeof value === "string");
}

function parseModels(rawProvider: Record<string, unknown>): Record<string, CatalogModelEntry> {
  const modelsRaw = isObject(rawProvider.models) ? rawProvider.models : {};
  const models: Record<string, CatalogModelEntry> = {};
  for (const [modelId, value] of Object.entries(modelsRaw)) {
    if (!isObject(value)) {
      continue;
    }
    const status = typeof value.status === "string" ? value.status.toLowerCase() : "";
    if (status === "deprecated") {
      continue;
    }
    if (value.tool_call === false) {
      continue;
    }
    const limit = isObject(value.limit) ? value.limit : {};
    models[modelId] = {
      name: typeof value.name === "string" ? value.name : undefined,
      contextWindow: normalizePositiveInt(limit.context),
      maxOutput: normalizePositiveInt(limit.output),
      reasoning: typeof value.reasoning === "boolean" ? value.reasoning : undefined,
    };
  }
  return models;
}

export function parseCatalogProviders(input: unknown): Record<string, CatalogProviderEntry> {
  if (!isObject(input)) {
    return {};
  }
  const providers: Record<string, CatalogProviderEntry> = {};
  for (const [providerId, value] of Object.entries(input)) {
    if (!isObject(value)) {
      continue;
    }
    const baseURL = parseBaseURL(value, providerId);
    if (!baseURL) {
      continue;
    }
    providers[providerId] = {
      id: typeof value.id === "string" && value.id.length > 0 ? value.id : providerId,
      name: typeof value.name === "string" ? value.name : providerId,
      type: parseProviderType(value),
      baseURL,
      env: parseEnvList(value),
      models: parseModels(value),
    };
  }
  return providers;
}

function getCachePath(dataDirAbs: string): string {
  return join(dataDirAbs, "cache", "models-dev.json");
}

export function summarizeCatalog(snapshot: CatalogSnapshot | null): CatalogStats {
  if (!snapshot) {
    return { providers: 0, models: 0 };
  }
  let modelCount = 0;
  for (const provider of Object.values(snapshot.providers)) {
    modelCount += Object.keys(provider.models).length;
  }
  return {
    providers: Object.keys(snapshot.providers).length,
    models: modelCount,
  };
}

function normalizeCacheFile(input: unknown): CatalogSnapshot | null {
  if (!isObject(input)) {
    return null;
  }
  const typed = input as CacheFileShape;
  if (typeof typed.fetchedAt !== "string") {
    return null;
  }
  let providers = normalizeCachedProviders(typed.providers);
  if (Object.keys(providers).length === 0) {
    providers = parseCatalogProviders(typed.providers);
  }
  return {
    fetchedAt: typed.fetchedAt,
    providers,
  };
}

function normalizeCachedProviders(input: unknown): Record<string, CatalogProviderEntry> {
  if (!isObject(input)) {
    return {};
  }
  const providers: Record<string, CatalogProviderEntry> = {};
  for (const [providerId, value] of Object.entries(input)) {
    if (!isObject(value)) {
      continue;
    }
    const type =
      value.type === "anthropic" || value.type === "openai-compatible"
        ? value.type
        : "openai-compatible";
    const baseURL = typeof value.baseURL === "string" ? value.baseURL : "";
    if (!baseURL) {
      continue;
    }
    const env = Array.isArray(value.env)
      ? value.env.filter((entry): entry is string => typeof entry === "string")
      : [];
    const modelsRaw = isObject(value.models) ? value.models : {};
    const models: Record<string, CatalogModelEntry> = {};
    for (const [modelId, modelValue] of Object.entries(modelsRaw)) {
      if (!isObject(modelValue)) {
        continue;
      }
      models[modelId] = {
        name: typeof modelValue.name === "string" ? modelValue.name : undefined,
        contextWindow: normalizePositiveInt(modelValue.contextWindow),
        maxOutput: normalizePositiveInt(modelValue.maxOutput),
        reasoning:
          typeof modelValue.reasoning === "boolean" ? modelValue.reasoning : undefined,
      };
    }
    providers[providerId] = {
      id: typeof value.id === "string" && value.id.length > 0 ? value.id : providerId,
      name: typeof value.name === "string" ? value.name : providerId,
      type,
      baseURL,
      env,
      models,
    };
  }
  return providers;
}

export function loadCatalogCacheSync(dataDirAbs: string): CatalogSnapshot | null {
  const cachePath = getCachePath(dataDirAbs);
  if (!existsSync(cachePath)) {
    return null;
  }
  try {
    const raw = readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    return normalizeCacheFile(parsed);
  } catch {
    return null;
  }
}

export function isCatalogStale(snapshot: CatalogSnapshot | null, ttlHours: number): boolean {
  if (!snapshot) {
    return true;
  }
  const fetchedAtMs = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(fetchedAtMs)) {
    return true;
  }
  const ttlMs = Math.max(1, ttlHours) * 60 * 60 * 1000;
  return Date.now() - fetchedAtMs >= ttlMs;
}

async function fetchCatalogPayload(timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch("https://models.dev/api.json", {
      method: "GET",
      signal: controller.signal,
      headers: {
        accept: "application/json",
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshCatalogCache(dataDirAbs: string): Promise<CatalogRefreshResult> {
  const payload = await fetchCatalogPayload(15000);
  const providers = parseCatalogProviders(payload);
  const snapshot: CatalogSnapshot = {
    fetchedAt: new Date().toISOString(),
    providers,
  };
  const cachePath = getCachePath(dataDirAbs);
  await mkdir(join(dataDirAbs, "cache"), { recursive: true });
  await writeFile(cachePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  return {
    snapshot,
    stats: summarizeCatalog(snapshot),
  };
}
