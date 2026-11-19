// Ratchet command line: node scripts/ratchet-cli.ts [--init] [files...]
// Wires the oxlint source and the checked-in allowance to the pure core.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { runRatchet, type Allowance } from "./ratchet.ts";
import {
  BaseAllowanceError,
  readBaseAllowance,
  readRenames,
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
  const modes = argv.filter((arg) => arg.startsWith("--"));
  if (
    modes.some(
      (arg) => !["--init", "--shrink", "--transfer", "--report"].includes(arg)
    ) ||
    modes.length > 1
  ) {
    console.error("ratchet: invalid mode flag");
    return 2;
  }
  const mode = modes[0] ?? "--check";
  const args = argv.filter((arg) => !arg.startsWith("--"));
  if (mode === "--transfer" && args.length !== 2) {
    console.error("usage: --transfer <from> <to>");
    return 2;
  }
  if ((mode === "--report" || mode === "--init") && args.length) {
    console.error(`${mode} does not take file paths`);
    return 2;
  }
  const files = args;
  const sources = [oxlintSource({ run: runOxlint, root })];
  const scope =
    files.length > 0
      ? files.map((file) => (isAbsolute(file) ? relative(root, file) : file))
      : undefined;
  if (mode === "--init") {
    const { nextAllowance } = runRatchet({
      mode: "init",
      files: scope,
      sources,
      allowance: {},
    });
    writeAllowance(nextAllowance ?? {});
    console.log(
      `Wrote ${Object.keys(nextAllowance ?? {}).length} allowance entries.`
    );
    return 0;
  }
  if (mode === "--shrink" || mode === "--report" || mode === "--transfer") {
    const allowance = readAllowance();
    const result = runRatchet({
      mode: mode.slice(2) as "shrink" | "report" | "transfer",
      files:
        mode === "--shrink" && files.length
          ? files.map((file) =>
              isAbsolute(file) ? relative(root, file) : file
            )
          : undefined,
      sources,
      allowance,
      transfer:
        mode === "--transfer" ? { from: files[0]!, to: files[1]! } : undefined,
    });
    if (!result.ok) return 1;
    if (result.report) console.log(JSON.stringify(result.report));
    else if (result.nextAllowance) {
      writeAllowance(result.nextAllowance);
      console.log(
        mode === "--transfer"
          ? `Transferred ${files[0]} to ${files[1]}.`
          : "Shrank ratchet allowance."
      );
    }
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
  let renames;
  try {
    renames = readRenames({
      root,
      baseRef: process.env.RATCHET_BASE_REF ?? "origin/main",
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const { ok, failures } = runRatchet({
    mode: "check",
    files: scope,
    sources,
    allowance: readAllowance(),
    baseAllowance,
    renames,
  });
  for (const { file, line, column, rule, message } of failures) {
    console.error(`${file}:${line}:${column}: ${rule}: ${message}`);
  }
  if (!ok) {
    console.error(`ratchet: ${failures.length} check failure(s)`);
  }
  return ok ? 0 : 1;
}

function writeAllowance(allowance: Allowance): void {
  const contents = `${JSON.stringify(allowance, null, 2)}\n`;
  if (readFileSync(allowancePath, "utf8") !== contents)
    writeFileSync(allowancePath, contents);
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
