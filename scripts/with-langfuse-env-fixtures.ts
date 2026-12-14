import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by the with-langfuse-env tests. Synthetic values only.

export const wrapper = fileURLToPath(
  new URL("./with-langfuse-env.mjs", import.meta.url),
);

// The child checks the values and exits 0 or 1 without printing, so a leaking
// wrapper is the only way a value reaches the output.
export const SECRET = "synthetic-secret-value-0001";
export const PUBLIC = "synthetic-public-value-0002";
export const BASE = "https://langfuse.example.invalid";

export const CHILD = `
const e = process.env;
const ok =
  e.LANGFUSE_ENABLED === "1" &&
  e.LANGFUSE_SECRET_KEY === process.argv[1] &&
  e.LANGFUSE_PUBLIC_KEY === process.argv[2] &&
  e.LANGFUSE_BASE_URL === process.argv[3] &&
  e.UNRELATED_KEY === undefined;
process.exit(ok ? 0 : 1);
`;

export const ABSENT_CHILD = `
const e = process.env;
const set = Object.keys(e).filter((k) => k.startsWith("LANGFUSE_"));
process.exit(set.length === 0 ? 0 : 1);
`;

export const INHERITED = {
  LANGFUSE_SECRET_KEY: "inherited-secret-value-0003",
  LANGFUSE_PUBLIC_KEY: "inherited-public-value-0004",
  LANGFUSE_BASE_URL: "https://inherited.example.invalid",
  LANGFUSE_ENABLED: "1",
};

export const COMPLETE = [
  `LANGFUSE_SECRET_KEY=${SECRET}`,
  `LANGFUSE_PUBLIC_KEY=${PUBLIC}`,
  `LANGFUSE_BASE_URL=${BASE}`,
  "",
].join("\n");

// Root ignores file modes and ownership, so those checks cannot be exercised.
export const asRoot = process.getuid?.() === 0;

export function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "with-langfuse-env-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The operator's file is private (0600); tests mirror that unless they probe
// the permission checks.
export function writePrivate(file: string, text: string, mode = 0o600) {
  writeFileSync(file, text);
  chmodSync(file, mode);
}

export function run(
  file: string,
  childArgs: string[],
  inherited: Record<string, string> = {},
) {
  const env = { PATH: process.env.PATH, ...inherited };
  return spawnSync(
    process.execPath,
    [wrapper, file, "--", process.execPath, ...childArgs],
    { encoding: "utf8", env },
  );
}

export function assertNoValues(
  result: { stdout: string; stderr: string },
  ...values: string[]
) {
  for (const value of values) {
    assert.ok(!result.stdout.includes(value), "stdout leaked a value");
    assert.ok(!result.stderr.includes(value), "stderr leaked a value");
  }
}
