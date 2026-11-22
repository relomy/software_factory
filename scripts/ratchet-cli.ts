// Ratchet command line: node scripts/ratchet-cli.ts [--init] [files...]
// Wires the oxlint source and the checked-in allowance to the pure core.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { runRatchet, type Allowance } from "./ratchet.ts";
import { baseCountCheck, countCheck } from "./ratchet-count-rules.ts";
import {
  BaseAllowanceError,
  readBaseAllowance,
  readRenames,
  type GitRun,
} from "./ratchet-base-allowance.ts";
import { typeScriptTransferRefusal } from "./ratchet-transfer.ts";
import { oxlintSource, type OxlintRun } from "./ratchet-oxlint.ts";
import { formatRatchetFailures, transferNote } from "./ratchet-hints.ts";
import {
  allowanceFile,
  checkTypeScript,
  committedSeed,
  intersectTypeScriptAllowances,
  lintAllowance,
  mergeAllowances,
  reviewedSeed,
  trackedJavaScript,
  transferredTypeScript,
  typescriptAllowance,
  typescriptRule,
  typescriptSource,
} from "./ratchet-typescript.ts";

const root = join(import.meta.dirname, "..");
const allowancePath = join(root, allowanceFile);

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

function readAllowance(
  contents = readFileSync(allowancePath, "utf8")
): Allowance {
  const parsed: unknown = JSON.parse(contents);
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

function main(argv: string[], git: GitRun): number {
  const modes = argv.filter((arg) => arg.startsWith("--"));
  if (
    modes.some(
      (arg) =>
        ![
          "--init",
          "--shrink",
          "--transfer",
          "--report",
          "--staged",
          "--committed",
        ].includes(arg)
    ) ||
    modes.length > 1
  ) {
    console.error("ratchet: invalid mode flag");
    return 2;
  }
  const mode = modes[0] ?? "--check";
  const args = argv.filter((arg) => !arg.startsWith("--"));
  if (
    (mode === "--committed" && args.length !== 1) ||
    (mode === "--staged" && args.length !== 0)
  ) {
    console.error("usage: --staged or --committed <comparison-revision>");
    return 2;
  }
  if (mode === "--transfer" && args.length !== 2) {
    console.error("usage: --transfer <from> <to>");
    return 2;
  }
  if ((mode === "--report" || mode === "--init") && args.length) {
    console.error(`${mode} does not take file paths`);
    return 2;
  }
  const files = mode === "--committed" ? [] : args;
  const sources =
    mode === "--staged" ? [] : [oxlintSource({ run: runOxlint, root })];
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
      counts: countCheck({ git, root, base: () => undefined }),
    });
    writeAllowance(
      mergeAllowances(nextAllowance ?? {}, typescriptAllowance(readAllowance()))
    );
    console.log(
      `Wrote ${Object.keys(nextAllowance ?? {}).length} allowance entries.`
    );
    return 0;
  }
  if (mode === "--shrink" || mode === "--report" || mode === "--transfer") {
    const allowance = readAllowance();
    const [from, to] = files;
    if (
      mode === "--transfer" &&
      !lintAllowance(allowance)[from!] &&
      allowance[from!]?.[typescriptRule]
    ) {
      const refusal = typeScriptTransferRefusal(from!, to!, {
        root,
        git,
        baseRef: process.env.RATCHET_BASE_REF,
      });
      if (refusal) {
        console.error(refusal);
        return 1;
      }
      delete allowance[from!];
      writeAllowance(allowance);
      console.log(
        `Dropped ${typescriptRule} for ${from} after Git detected the rename to ${to}. Later staged and committed checks cannot verify the pairing.`
      );
      return 0;
    }
    const paths = mode === "--transfer" ? [] : trackedJavaScript(git);
    const result = runRatchet({
      mode: mode.slice(2) as "shrink" | "report" | "transfer",
      files: mode === "--shrink" ? scope : undefined,
      sources: [...sources, typescriptSource(paths)],
      allowance: mode === "--transfer" ? lintAllowance(allowance) : allowance,
      transfer:
        mode === "--transfer" ? { from: files[0]!, to: files[1]! } : undefined,
    });
    if (!result.ok) {
      if (result.reason) console.error(`ratchet: ${result.reason}`);
      return 1;
    }
    if (result.report) {
      const row = result.report.rules[typescriptRule] ?? {
        files: 0,
        violations: 0,
      };
      console.log(
        JSON.stringify({
          rules: {
            ...result.report.rules,
            [typescriptRule]: { ...row, paths },
          },
        })
      );
    } else if (result.nextAllowance) {
      writeAllowance(
        mode === "--transfer"
          ? mergeAllowances(
              result.nextAllowance,
              transferredTypeScript(allowance, from!, to!)
            )
          : result.nextAllowance
      );
      console.log(
        mode === "--transfer"
          ? `Transferred ${files[0]} to ${files[1]}: ${Object.entries(
              result.moved ?? {}
            )
              .map(([rule, amount]) => `${rule}=${amount}`)
              .join(", ")}. ${transferNote}`
          : "Shrank ratchet allowance."
      );
    }
    return 0;
  }
  const revision = mode === "--committed" ? "HEAD" : undefined;
  const staged = mode === "--staged";
  const baseOptions = {
    root,
    git,
    baseRef: process.env.RATCHET_BASE_REF ?? "origin/main",
    comparison: revision ? args[0] : staged ? "HEAD" : undefined,
    snapshot: revision
      ? ("committed" as const)
      : staged
        ? ("index" as const)
        : undefined,
  };
  let baseAllowance;
  let renames;
  let counts;
  try {
    baseAllowance = readBaseAllowance(baseOptions);
    renames = readRenames(baseOptions);
    counts = baseCountCheck(baseOptions);
  } catch (error) {
    if (!(error instanceof BaseAllowanceError)) throw error;
    console.error(error.message);
    return 1;
  }
  const allowance = readAllowance(
    revision
      ? git("show", `HEAD:${allowanceFile}`)
      : staged
        ? git("show", `:${allowanceFile}`)
        : undefined
  );
  const { failures } = runRatchet({
    mode: "check",
    files: scope,
    sources,
    allowance: lintAllowance(allowance),
    baseAllowance: lintAllowance(baseAllowance),
    renames,
    counts,
  });
  if (scope === undefined) {
    const head =
      mode === "--check"
        ? readBaseAllowance({ root, git, snapshot: "index" })
        : baseAllowance;
    const seed =
      Object.keys(typescriptAllowance(baseAllowance)).length === 0 &&
      Object.keys(typescriptAllowance(allowance)).length > 0
        ? mode === "--check"
          ? committedSeed(git, baseOptions.baseRef)
          : reviewedSeed(
              git,
              allowance,
              baseOptions.comparison ?? "HEAD",
              revision
            )
        : undefined;
    failures.push(
      ...checkTypeScript(
        trackedJavaScript(git, revision),
        allowance,
        mode === "--check"
          ? intersectTypeScriptAllowances(seed ?? baseAllowance, head)
          : (seed ?? baseAllowance)
      )
    );
  }
  if (failures.length) {
    console.error(
      formatRatchetFailures(failures, renames, lintAllowance(allowance))
    );
  }
  return failures.length ? 1 : 0;
}

function writeAllowance(allowance: Allowance): void {
  const contents = `${JSON.stringify(allowance, null, 2)}\n`;
  if (readFileSync(allowancePath, "utf8") !== contents)
    writeFileSync(allowancePath, contents);
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
  );
}
