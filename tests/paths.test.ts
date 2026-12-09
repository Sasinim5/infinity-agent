/** REVIEW F-09 + credential block: path identity and sensitive-file guard. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPathReadable,
  assertWithinCwd,
  canonicalPathForCompare,
} from "../src/util/paths";

describe("canonicalPathForCompare (F-09)", () => {
  test("junction alias maps to the same identity as the real path", () => {
    const base = mkdtempSync(join(tmpdir(), "ia-paths-"));
    const realDir = join(base, "real");
    mkdirSync(realDir);
    const file = join(realDir, "a.txt");
    writeFileSync(file, "x");
    const alias = join(base, "alias");
    symlinkSync(realDir, alias, "junction");
    expect(canonicalPathForCompare(join(alias, "a.txt"))).toBe(canonicalPathForCompare(file));
  });

  test("relative and absolute forms of the same file agree", () => {
    const base = mkdtempSync(join(tmpdir(), "ia-paths-"));
    const file = join(base, "b.txt");
    writeFileSync(file, "x");
    expect(canonicalPathForCompare(file)).toBe(canonicalPathForCompare(join(base, ".", "b.txt")));
  });
});

describe("credential file hard block", () => {
  const target = join(process.env.USERPROFILE ?? "/root", ".infinity-agent", "auth.json");
  const serverToken = join(process.cwd(), "data", "server-token");
  test("blocked for reads regardless of allowOutside", () => {
    expect(() => assertPathReadable(process.cwd(), target, false, [])).toThrow(/credential/);
    expect(() => assertPathReadable(process.cwd(), target, true, [])).toThrow(/credential/);
  });
  test("blocked through a read-only whitelist root", () => {
    expect(() =>
      assertPathReadable(process.cwd(), target, false, [process.env.USERPROFILE ?? "/root"]),
    ).toThrow(/credential/);
  });
  test("blocked for writes", () => {
    expect(() => assertWithinCwd(process.cwd(), target, true)).toThrow(/credential/);
  });
  test("blocks data-dir server-token as sensitive", () => {
    expect(() => assertPathReadable(process.cwd(), serverToken, true, [process.cwd()])).toThrow(
      /credential/,
    );
    expect(() => assertWithinCwd(process.cwd(), serverToken, true)).toThrow(/credential/);
  });
  test("blocks server-token through symlink alias via realpath", () => {
    const base = mkdtempSync(join(tmpdir(), "ia-sensitive-"));
    const realDir = join(base, "real");
    const aliasDir = join(base, "alias");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, "server-token"), "secret");
    symlinkSync(realDir, aliasDir, "junction");
    expect(() =>
      assertPathReadable(process.cwd(), join(aliasDir, "server-token"), true, [base]),
    ).toThrow(/credential/);
  });
  test("normal files unaffected", () => {
    expect(() => assertPathReadable(process.cwd(), join(process.cwd(), "package.json"), false, [])).not.toThrow();
  });
});
