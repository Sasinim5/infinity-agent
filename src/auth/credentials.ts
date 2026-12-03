import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

interface StoredCredential {
  apiKey: string;
}

type StoredCredentials = Record<string, StoredCredential>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeCredentials(raw: unknown): StoredCredentials {
  if (!isObject(raw)) {
    return {};
  }
  const out: StoredCredentials = {};
  for (const [providerId, value] of Object.entries(raw)) {
    if (!isObject(value) || typeof value.apiKey !== "string") {
      continue;
    }
    const apiKey = value.apiKey.trim();
    if (!apiKey) {
      continue;
    }
    out[providerId] = { apiKey };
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
  if (value.length <= 6) {
    return "***";
  }
  return `${value.slice(0, 5)}...${value.slice(-2)}`;
}

export class CredentialStore {
  private readonly path: string;
  private entries: StoredCredentials;

  private constructor(path: string, entries: StoredCredentials) {
    this.path = path;
    this.entries = entries;
  }

  static async load(path = getDefaultCredentialsPath()): Promise<CredentialStore> {
    let entries: StoredCredentials = {};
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
    return Boolean(this.entries[providerId]?.apiKey);
  }

  getSaved(providerId: string): string | null {
    return this.entries[providerId]?.apiKey ?? null;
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
    const saved = this.entries[providerId]?.apiKey ?? null;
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

  async save(providerId: string, apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error("API key cannot be empty.");
    }
    this.entries[providerId] = { apiKey: trimmed };
    await this.persist();
  }

  async remove(providerId: string): Promise<boolean> {
    if (!this.entries[providerId]) {
      return false;
    }
    delete this.entries[providerId];
    await this.persist();
    return true;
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
