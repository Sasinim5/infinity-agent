import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  applyPendingDataDirChange,
  clearFailedDataDirChange,
  readFailedDataDirChange,
  readPendingDataDirChange,
  recordFailedDataDirChange,
  writePendingDataDirChange,
} from "./dataDirMigration";

async function withTempDir(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "ia-data-dir-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeConfig(root: string, dataDir: string): Promise<string> {
  const configPath = join(root, "config.json");
  await writeFile(configPath, JSON.stringify({ dataDir, keepMe: "preserved" }), "utf8");
  return configPath;
}

async function makeSource(root: string): Promise<string> {
  const source = join(root, "source");
  await mkdir(join(source, "logs"), { recursive: true });
  await writeFile(join(source, "agent.db"), "source-database", "utf8");
  await writeFile(join(source, "agent.db-wal"), "source-wal", "utf8");
  await writeFile(join(source, "logs", "app.jsonl"), "log-entry\n", "utf8");
  return source;
}

describe("data directory migration", () => {
  test("corrupt config aborts migration and leaves the original bytes untouched (IA-R4-02)", async () => {
    await withTempDir(async (root) => {
      const source = await makeSource(root);
      const target = join(root, "target");
      const configPath = join(root, "config.json");
      const corrupt = "{ not valid json ,,,";
      await writeFile(configPath, corrupt, "utf8");
      await writePendingDataDirChange(configPath, { source, target, action: "migrate" });

      await expect(applyPendingDataDirChange(configPath)).rejects.toThrow(/refusing to migrate/);
      // The original (corrupt) config must NOT be overwritten with a bare {dataDir}.
      expect(await readFile(configPath, "utf8")).toBe(corrupt);
    });
  });

  test("migrates all files to an absent target and keeps the source", async () => {
    await withTempDir(async (root) => {
      const source = await makeSource(root);
      const target = join(root, "nested", "target");
      const configPath = await writeConfig(root, source);
      await writePendingDataDirChange(configPath, { source, target, action: "migrate" });

      await applyPendingDataDirChange(configPath);

      expect(await readFile(join(target, "agent.db"), "utf8")).toBe("source-database");
      expect(await readFile(join(target, "agent.db-wal"), "utf8")).toBe("source-wal");
      expect(await readFile(join(target, "logs", "app.jsonl"), "utf8")).toBe("log-entry\n");
      expect(await readFile(join(source, "agent.db"), "utf8")).toBe("source-database");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      expect(config.dataDir).toBe(resolve(target));
      expect(config.keepMe).toBe("preserved");
      expect(await readPendingDataDirChange(configPath)).toBeNull();
    });
  });

  test("backs up a non-empty target before replacing it", async () => {
    await withTempDir(async (root) => {
      const source = await makeSource(root);
      const target = join(root, "target");
      await mkdir(target);
      await writeFile(join(target, "agent.db"), "old-target", "utf8");
      const configPath = await writeConfig(root, source);
      await writePendingDataDirChange(configPath, { source, target, action: "replace" });

      await applyPendingDataDirChange(configPath);

      expect(await readFile(join(target, "agent.db"), "utf8")).toBe("source-database");
      const backups = (await readdir(root)).filter((name) => name.startsWith("target.backup-"));
      expect(backups).toHaveLength(1);
      expect(await readFile(join(root, backups[0], "agent.db"), "utf8")).toBe("old-target");
      expect(await readFile(join(source, "agent.db"), "utf8")).toBe("source-database");
    });
  });

  test("uses an existing target without copying either data set", async () => {
    await withTempDir(async (root) => {
      const source = await makeSource(root);
      const target = join(root, "target");
      await mkdir(target);
      await writeFile(join(target, "agent.db"), "target-database", "utf8");
      const configPath = await writeConfig(root, source);
      await writePendingDataDirChange(configPath, { source, target, action: "use-target" });

      await applyPendingDataDirChange(configPath);

      expect(await readFile(join(source, "agent.db"), "utf8")).toBe("source-database");
      expect(await readFile(join(target, "agent.db"), "utf8")).toBe("target-database");
      expect(JSON.parse(await readFile(configPath, "utf8")).dataDir).toBe(resolve(target));
      expect(await readPendingDataDirChange(configPath)).toBeNull();
    });
  });

  test("refuses migration when the target gains data before restart", async () => {
    await withTempDir(async (root) => {
      const source = await makeSource(root);
      const target = join(root, "target");
      await mkdir(target);
      const configPath = await writeConfig(root, source);
      await writePendingDataDirChange(configPath, { source, target, action: "migrate" });
      await writeFile(join(target, "agent.db"), "target-changed", "utf8");

      await expect(applyPendingDataDirChange(configPath)).rejects.toThrow("no longer empty");

      expect(await readFile(join(source, "agent.db"), "utf8")).toBe("source-database");
      expect(await readFile(join(target, "agent.db"), "utf8")).toBe("target-changed");
      expect(JSON.parse(await readFile(configPath, "utf8")).dataDir).toBe(source);
      expect(await readPendingDataDirChange(configPath)).not.toBeNull();
    });
  });

  test("records failed migration metadata and clears pending", async () => {
    await withTempDir(async (root) => {
      const source = await makeSource(root);
      const target = join(root, "target");
      const configPath = await writeConfig(root, source);
      await writePendingDataDirChange(configPath, { source, target, action: "migrate" });

      await recordFailedDataDirChange(configPath, "simulated failure");

      const failed = await readFailedDataDirChange(configPath);
      expect(failed?.source).toBe(resolve(source));
      expect(failed?.target).toBe(resolve(target));
      expect(failed?.action).toBe("migrate");
      expect(failed?.error).toBe("simulated failure");
      expect(await readPendingDataDirChange(configPath)).toBeNull();
      await clearFailedDataDirChange(configPath);
      expect(await readFailedDataDirChange(configPath)).toBeNull();
    });
  });
});
