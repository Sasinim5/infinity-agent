import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export interface StoredKey {
  id: string;
  key: string;
  label: string | null;
  addedAt: string;
  /** Last main model used with this key ("provider/modelId") — switching keys restores it. */
  lastModel?: string | null;
}

interface ProviderKeys {
  keys: StoredKey[];
  activeId: string | null;
}

type StoredCredentialsV2 = Record<string, ProviderKeys>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function newKeyId(): string {
  return `k_${randomBytes(6).toString("hex")}`;
}

function normalizeCredentials(raw: unknown): StoredCredentialsV2 {
  if (!isObject(raw)) {
    return {};
  }
  const out: StoredCredentialsV2 = {};
  for (const [providerId, value] of Object.entries(raw)) {
    if (!isObject(value)) {
      continue;
    }
    // v2 shape: { keys: [...], activeId }
    if (Array.isArray(value.keys)) {
      const keys: StoredKey[] = [];
      for (const item of value.keys) {
        if (!isObject(item) || typeof item.key !== "string" || !item.key.trim()) {
          continue;
        }
        keys.push({
          id: typeof item.id === "string" && item.id ? item.id : newKeyId(),
          key: item.key.trim(),
          label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : null,
          addedAt: typeof item.addedAt === "string" ? item.addedAt : new Date().toISOString(),
          lastModel: typeof item.lastModel === "string" && item.lastModel ? item.lastModel : null,
        });
      }
      const activeId =
        typeof value.activeId === "string" && keys.some((k) => k.id === value.activeId)
          ? value.activeId
          : (keys[0]?.id ?? null);
      if (keys.length > 0) {
        out[providerId] = { keys, activeId };
      }
      continue;
    }
    // v1 shape: { apiKey: "..." } -> migrate to a one-key pool.
    if (typeof value.apiKey === "string" && value.apiKey.trim()) {
      const id = newKeyId();
      out[providerId] = {
        keys: [{ id, key: value.apiKey.trim(), label: null, addedAt: new Date().toISOString() }],
        activeId: id,
      };
    }
  }
  return out;
}

async function chmodBestEffort(path: string, mode: number): Promise<void> {
  if (process.platform === "win32") {
    // Best-effort ACL hardening: grant the current user full control FIRST
    // (directories get inheritable ACEs so children are never locked out),
    // then strip inheritance only if the grant succeeded. This ordering
    // guarantees we can never produce an empty DACL (EPERM for everyone).
    const user = process.env.USERNAME;
    if (!user) {
      return;
    }
    const grant = mode === 0o700 ? `${user}:(OI)(CI)F` : `${user}:F`;
    await new Promise<void>((resolvePromise) => {
      execFile(
        "icacls",
        [path, "/grant:r", grant],
        { windowsHide: true },
        (grantError) => {
          if (grantError) {
            resolvePromise();
            return;
          }
          execFile(
            "icacls",
            [path, "/inheritance:r"],
            { windowsHide: true },
            () => resolvePromise(),
          );
        },
      );
    });
    return;
  }
  try {
    await chmod(path, mode);
  } catch {
    // ignore
  }
}

export function getDefaultCredentialsPath(): string {
  return join(homedir(), ".infinity-agent", "auth.json");
}

export function maskApiKey(apiKey: string): string {
  const value = apiKey.trim();
  // OAuth credential JSON is stored as key material — never show fragments.
  if (value.startsWith('{"type":"oauth"') || value.startsWith('{ "type": "oauth"')) {
    return "oauth token";
  }
  if (value.length <= 6) {
    return "***";
  }
  return `${value.slice(0, 5)}...${value.slice(-2)}`;
}

export interface KeyInfo {
  id: string;
  label: string;
  masked: string;
  active: boolean;
  addedAt: string;
  lastModel: string | null;
}

export class CredentialStore {
  private readonly path: string;
  private entries: StoredCredentialsV2;

  private constructor(path: string, entries: StoredCredentialsV2) {
    this.path = path;
    this.entries = entries;
  }

  static async load(path = getDefaultCredentialsPath()): Promise<CredentialStore> {
    let entries: StoredCredentialsV2 = {};
    try {
      const raw = await readFile(path, "utf8");
      entries = normalizeCredentials(JSON.parse(raw));
    } catch {
      entries = {};
    }
    return new CredentialStore(path, entries);
  }

  getPath(): string {
    return this.path;
  }

  hasSaved(providerId: string): boolean {
    return (this.entries[providerId]?.keys.length ?? 0) > 0;
  }

  /** Active saved key (backward-compatible single-key getter). */
  getSaved(providerId: string): string | null {
    const pool = this.entries[providerId];
    if (!pool) {
      return null;
    }
    const active = pool.keys.find((k) => k.id === pool.activeId) ?? pool.keys[0];
    return active?.key ?? null;
  }

  listKeys(providerId: string): KeyInfo[] {
    const pool = this.entries[providerId];
    if (!pool) {
      return [];
    }
    return pool.keys.map((k) => ({
      id: k.id,
      label: k.label ?? maskApiKey(k.key),
      masked: maskApiKey(k.key),
      active: k.id === pool.activeId,
      addedAt: k.addedAt,
      lastModel: k.lastModel ?? null,
    }));
  }

  async setKeyLastModel(providerId: string, keyId: string, model: string): Promise<void> {
    const pool = this.entries[providerId];
    const key = pool?.keys.find((k) => k.id === keyId);
    if (!key) {
      return;
    }
    key.lastModel = model;
    await this.persist();
  }

  getKeyLastModel(providerId: string, keyId: string): string | null {
    const key = this.entries[providerId]?.keys.find((k) => k.id === keyId);
    return key?.lastModel ?? null;
  }

  /**
   * Replace a key's material in-place (matched by current material). Used by
   * OAuth adapters to persist refreshed tokens. Returns true when updated.
   */
  async updateKeyByMaterial(
    providerId: string,
    oldMaterial: string,
    newMaterial: string,
  ): Promise<boolean> {
    const pool = this.entries[providerId];
    const key = pool?.keys.find((k) => k.key === oldMaterial);
    if (!key) {
      return false;
    }
    key.key = newMaterial;
    await this.persist();
    return true;
  }

  async addKey(providerId: string, apiKey: string, label?: string): Promise<string> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("API key cannot be empty.");
    }
    const pool = (this.entries[providerId] ??= { keys: [], activeId: null });
    // De-duplicate by key material.
    const existing = pool.keys.find((k) => k.key === trimmed);
    if (existing) {
      pool.activeId = existing.id;
      await this.persist();
      return existing.id;
    }
    const id = newKeyId();
    pool.keys.push({
      id,
      key: trimmed,
      label: label?.trim() ? label.trim() : null,
      addedAt: new Date().toISOString(),
    });
    if (!pool.activeId) {
      pool.activeId = id;
    }
    await this.persist();
    return id;
  }

  async removeKey(providerId: string, keyId: string): Promise<boolean> {
    const pool = this.entries[providerId];
    if (!pool) {
      return false;
    }
    const index = pool.keys.findIndex((k) => k.id === keyId);
    if (index < 0) {
      return false;
    }
    pool.keys.splice(index, 1);
    if (pool.keys.length === 0) {
      delete this.entries[providerId];
    } else if (pool.activeId === keyId) {
      pool.activeId = pool.keys[0].id;
    }
    await this.persist();
    return true;
  }

  async setActiveKey(providerId: string, keyId: string): Promise<boolean> {
    const pool = this.entries[providerId];
    if (!pool || !pool.keys.some((k) => k.id === keyId)) {
      return false;
    }
    pool.activeId = keyId;
    await this.persist();
    return true;
  }

  /** Cycle the active key to the next one (quick switch on quota errors). */
  async rotateActiveKey(providerId: string): Promise<KeyInfo | null> {
    const pool = this.entries[providerId];
    if (!pool || pool.keys.length === 0) {
      return null;
    }
    const index = pool.keys.findIndex((k) => k.id === pool.activeId);
    const next = pool.keys[(index + 1) % pool.keys.length];
    pool.activeId = next.id;
    await this.persist();
    return {
      id: next.id,
      label: next.label ?? maskApiKey(next.key),
      masked: maskApiKey(next.key),
      active: true,
      addedAt: next.addedAt,
      lastModel: next.lastModel ?? null,
    };
  }

  async remove(providerId: string): Promise<boolean> {
    if (!this.entries[providerId]) {
      return false;
    }
    delete this.entries[providerId];
    await this.persist();
    return true;
  }

  resolveApiKey(
    providerId: string,
    primaryEnv: string,
    catalogEnvs: string[],
  ): { apiKey: string | null; source: "env" | "saved" | null; envName?: string } {
    const envCandidates = [primaryEnv, ...catalogEnvs].filter((value) => value.length > 0);
    for (const envName of envCandidates) {
      const value = process.env[envName];
      if (typeof value === "string" && value.length > 0) {
        return { apiKey: value, source: "env", envName };
      }
    }
    const saved = this.getSaved(providerId);
    if (saved) {
      return { apiKey: saved, source: "saved" };
    }
    return { apiKey: null, source: null };
  }

  hasEnv(primaryEnv: string, catalogEnvs: string[]): boolean {
    const envCandidates = [primaryEnv, ...catalogEnvs].filter((value) => value.length > 0);
    return envCandidates.some((name) => {
      const value = process.env[name];
      return typeof value === "string" && value.length > 0;
    });
  }

  /** Backward-compatible single-key save: adds (or activates) a key. */
  async save(providerId: string, apiKey: string): Promise<void> {
    await this.addKey(providerId, apiKey);
  }

  private async persist(): Promise<void> {
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true });
    await chmodBestEffort(directory, 0o700);
    const serialized = `${JSON.stringify(this.entries, null, 2)}\n`;
    await writeFile(this.path, serialized, "utf8");
    await chmodBestEffort(this.path, 0o600);
  }
}
