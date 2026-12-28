// Ratchet command line: node scripts/ratchet-cli.ts [--init] [files...]
// Wires the oxlint source and the checked-in allowance to the pure core.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { runRatchet, type Allowance } from "./ratchet.ts";
import {
  allowanceFile,
  readAllowance as readAllowanceFile,
  writeAllowance as writeAllowanceFile,
} from "./ratchet-allowance-file.ts";
import { countRules } from "./ratchet-count-rules.ts";
import { hiddenCastSource } from "./ratchet-hidden-casts.ts";
import {
  BaseAllowanceError,
  readComparison,
  type GitRun,
} from "./ratchet-base-allowance.ts";
import {
  seedConversion,
  seededMessage,
  typeScriptTransferRefusal,
} from "./ratchet-transfer.ts";
import {
  oxlintSource,
  oxlintThreadArgs,
  type OxlintRun,
} from "./ratchet-oxlint.ts";
import { formatRatchetFailures, transferNote } from "./ratchet-hints.ts";
import {
  checkTypeScript,
  intersectTypeScriptAllowances,
  lintAllowance,
  mergeAllowances,
  trackedJavaScript,
  transferredTypeScript,
  typescriptAllowance,
  typescriptRule,
  typescriptSource,
} from "./ratchet-typescript.ts";

const root = join(import.meta.dirname, "..");
const allowancePath = join(root, allowanceFile);

const runOxlint: OxlintRun = (args) => {
  const result = spawnSync(
    join(root, "node_modules", ".bin", "oxlint"),
    [...args, ...oxlintThreadArgs(process.env)],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.error) {
    throw result.error;
  }
  // Exit 1 means diagnostics were found; anything else without output is a failure.
  if (result.stdout.trim() === "") {
    throw new Error(`oxlint produced no output: ${result.stderr}`);
  }
  return result.stdout;
};

const readAllowance = (contents?: string) =>
  readAllowanceFile(allowancePath, contents);
const writeAllowance = (allowance: Allowance) =>
  writeAllowanceFile(allowancePath, allowance);

type Mode =
  | "--check"
  | "--init"
  | "--shrink"
  | "--transfer"
  | "--report"
  | "--staged"
  | "--committed";
type ComparisonRequest = Parameters<typeof readComparison>[1];
type Invocation =
  | { usage: string }
  | { mode: Mode; args: string[]; comparisonRequest: ComparisonRequest };

// Reads the mode flag and file arguments; a usage message means exit code 2.
function parseArguments(argv: string[]): Invocation {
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
        ].includes(arg),
    ) ||
    modes.length > 1
  ) {
    return { usage: "ratchet: invalid mode flag" };
  }
  const mode = (modes[0] ?? "--check") as Mode;
  const args = argv.filter((arg) => !arg.startsWith("--"));
  const [revision] = args;
  const comparisonRequest =
    mode === "--committed"
      ? args.length === 1 && revision !== undefined
        ? ({ mode, revision } as const)
        : undefined
      : ({ mode: mode === "--staged" ? "--staged" : "--check" } as const);
  if (
    comparisonRequest === undefined ||
    (mode === "--staged" && args.length !== 0)
  ) {
    return { usage: "usage: --staged or --committed <comparison-revision>" };
  }
  if (mode === "--transfer" && args.length !== 2) {
    return { usage: "usage: --transfer <from> <to>" };
  }
  if ((mode === "--report" || mode === "--init") && args.length) {
    return { usage: `${mode} does not take file paths` };
  }
  return { mode, args, comparisonRequest };
}

type Sources = Parameters<typeof runRatchet>[0]["sources"];

function runInit(scope: string[] | undefined, sources: Sources): number {
  const { nextAllowance, ok, reason } = runRatchet({
    mode: "init",
    files: scope,
    sources,
    allowance: {},
    counts: {
      rules: countRules,
      base: () => undefined,
      head: () => undefined,
    },
  });
  if (!ok) {
    console.error(`ratchet: ${reason}`);
    return 1;
  }
  writeAllowance(
    mergeAllowances(nextAllowance ?? {}, typescriptAllowance(readAllowance())),
  );
  console.log(
    `Wrote ${Object.keys(nextAllowance ?? {}).length} allowance entries.`,
  );
  return 0;
}

// --shrink, --report and --transfer: read the allowance, then rewrite or print it.
function runRewrite(
  mode: "--shrink" | "--report" | "--transfer",
  files: string[],
  scope: string[] | undefined,
  sources: Sources,
  git: GitRun,
): number {
  const allowance = readAllowance();
  const [from, to] = files;
  const seedFor = (next: Allowance) =>
    sources[0] === undefined
      ? next
      : seedConversion(next, from!, to!, sources[0]([to!]));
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
    const seeded = seedFor(allowance);
    writeAllowance(seeded);
    console.log(
      `Dropped ${typescriptRule} for ${from} after Git detected the rename to ${to}. Later staged and committed checks cannot verify the pairing.`,
    );
    const note = seededMessage(allowance, seeded, to!);
    if (note) console.log(note);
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
      }),
    );
  } else if (result.nextAllowance) {
    if (mode === "--transfer") {
      const merged = mergeAllowances(
        result.nextAllowance,
        transferredTypeScript(allowance, from!, to!),
      );
      const next = seedFor(merged);
      writeAllowance(next);
      console.log(
        `Transferred ${files[0]} to ${files[1]}: ${Object.entries(
          result.moved ?? {},
        )
          .map(([rule, amount]) => `${rule}=${amount}`)
          .join(", ")}. ${transferNote}`,
      );
      const note = seededMessage(merged, next, to!);
      if (note) console.log(note);
    } else {
      writeAllowance(result.nextAllowance);
      console.log("Shrank ratchet allowance.");
    }
  }
  return 0;
}

function runCheck(
  mode: "--check" | "--staged" | "--committed",
  comparisonRequest: ComparisonRequest,
  scope: string[] | undefined,
  sources: Sources,
  git: GitRun,
): number {
  let comparison;
  try {
    comparison = readComparison(
      { git, root, baseRef: process.env.RATCHET_BASE_REF },
      comparisonRequest,
    );
  } catch (error) {
    if (!(error instanceof BaseAllowanceError)) throw error;
    console.error(error.message);
    return 1;
  }
  const { baseAllowance, renames, counts } = comparison;
  const allowance = comparison.allowance();
  const { failures } = runRatchet({
    mode: "check",
    files: scope,
    sources,
    allowance: lintAllowance(allowance),
    baseAllowance: lintAllowance(baseAllowance),
    renames,
    counts,
    introduced: comparison.introduced(),
  });
  if (scope === undefined) {
    const head =
      mode === "--check" ? comparison.readHeadAllowance() : undefined;
    failures.push(
      ...checkTypeScript(
        comparison.trackedJavaScript(),
        allowance,
        head !== undefined
          ? intersectTypeScriptAllowances(baseAllowance, head)
          : baseAllowance,
      ),
    );
  }
  if (failures.length) {
    console.error(
      formatRatchetFailures(failures, renames, lintAllowance(allowance)),
    );
  }
  return failures.length ? 1 : 0;
}

// A file argument that is not on disk, checked before oxlint runs: oxlint
// prints "No files found" rather than JSON for it. A space in the argument
// usually means several paths were passed as one, which zsh does not split.
function missingPathMessage(missing: string[]): string {
  const lines = missing.map(
    (file) => `ratchet: no such file: ${JSON.stringify(file)}`,
  );
  if (missing.some((file) => /\s/.test(file))) {
    lines.push(
      "ratchet: several paths may have been passed as one argument; zsh does not split $VAR, so pass each path as its own argument.",
    );
  }
  return lines.join("\n");
}

function main(argv: string[], git: GitRun): number {
  const invocation = parseArguments(argv);
  if ("usage" in invocation) {
    console.error(invocation.usage);
    return 2;
  }
  const { mode, args, comparisonRequest } = invocation;
  const files = mode === "--committed" ? [] : args;
  if (mode === "--check" || mode === "--shrink") {
    const missing = files.filter(
      (file) => !existsSync(isAbsolute(file) ? file : join(root, file)),
    );
    if (missing.length > 0) {
      console.error(missingPathMessage(missing));
      return 2;
    }
  }
  const listSources = () =>
    git(
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
    )
      .split("\0")
      .filter(Boolean);
  const sources =
    mode === "--staged"
      ? []
      : [
          oxlintSource({ run: runOxlint, root }),
          hiddenCastSource({ root, list: listSources }),
        ];
  const scope =
    files.length > 0
      ? files.map((file) => (isAbsolute(file) ? relative(root, file) : file))
      : undefined;
  if (mode === "--init") {
    return runInit(scope, sources);
  }
  if (mode === "--shrink" || mode === "--report" || mode === "--transfer") {
    return runRewrite(mode, files, scope, sources, git);
  }
  return runCheck(mode, comparisonRequest, scope, sources, git);
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
