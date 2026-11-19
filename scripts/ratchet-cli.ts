// Ratchet command line: node scripts/ratchet-cli.ts [--init] [files...]
// Wires the oxlint source and the checked-in allowance to the pure core.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { runRatchet, type Allowance } from "./ratchet.ts";
import {
  BaseAllowanceError,
  readBaseAllowance,
} from "./ratchet-base-allowance.ts";
import { oxlintSource, type OxlintRun } from "./ratchet-oxlint.ts";

const root = join(import.meta.dirname, "..");
const allowancePath = join(root, "scripts", "ratchet-allowance.json");

const runOxlint: OxlintRun = (args) => {
  const result = spawnSync(join(root, "node_modules", ".bin", "oxlint"), args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  // Exit 1 means diagnostics were found; anything else without output is a failure.
  if (result.stdout.trim() === "") {
    throw new Error(`oxlint produced no output: ${result.stderr}`);
  }
  return result.stdout;
};

function readAllowance(): Allowance {
  const parsed: unknown = JSON.parse(readFileSync(allowancePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${allowancePath} must be an object of files`);
  }
  for (const [file, rules] of Object.entries(parsed)) {
    const valid =
      typeof rules === "object" &&
      rules !== null &&
      Object.values(rules).every(
        (n: unknown) => Number.isInteger(n) && (n as number) >= 1
      );
    if (!valid) {
      throw new Error(
        `${allowancePath}: ${file} must map rules to counts of 1 or more`
      );
    }
  }
  return parsed as Allowance;
}

function main(argv: string[]): number {
  const init = argv.includes("--init");
  const files = argv.filter((arg) => arg !== "--init");
  const sources = [oxlintSource({ run: runOxlint, root })];
  const scope =
    files.length > 0
      ? files.map((file) => (isAbsolute(file) ? relative(root, file) : file))
      : undefined;
  if (init) {
    const { nextAllowance } = runRatchet({
      mode: "init",
      files: scope,
      sources,
      allowance: {},
    });
    writeFileSync(allowancePath, `${JSON.stringify(nextAllowance, null, 2)}\n`);
    console.log(
      `Wrote ${Object.keys(nextAllowance ?? {}).length} allowance entries.`
    );
    return 0;
  }
  let baseAllowance;
  try {
    baseAllowance = readBaseAllowance({
      root,
      baseRef: process.env.RATCHET_BASE_REF ?? "origin/main",
    });
  } catch (error) {
    if (!(error instanceof BaseAllowanceError)) throw error;
    console.error(error.message);
    return 1;
  }
  const { ok, failures } = runRatchet({
    mode: "check",
    files: scope,
    sources,
    allowance: readAllowance(),
    baseAllowance,
  });
  for (const { file, line, column, rule, message } of failures) {
    console.error(`${file}:${line}:${column}: ${rule}: ${message}`);
  }
  if (!ok) {
    console.error(`ratchet: ${failures.length} check failure(s)`);
  }
  return ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
