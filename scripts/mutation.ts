import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  declaresDependencies,
  INSTALL_PROJECTS,
  projectInstall,
} from "./project-install.ts";
import {
  existingAncestor,
  exportSnapshot,
  git,
  selectSnapshot,
} from "./mutation/snapshot.ts";
import {
  assertReportedFiles,
  assessReport,
  evaluate,
  summaryMarkdown,
  undetectedMutations,
} from "./mutation/report.ts";
import {
  budgetMilliseconds,
  command,
  remainingMilliseconds,
  strykerConfiguration,
  workerCount,
} from "./mutation/run.ts";

export {
  assertIndexUnchanged,
  eligible,
  exportSnapshot,
  existingAncestor,
  parseEntries,
  selectSnapshot,
} from "./mutation/snapshot.ts";
export {
  assertReportedFiles,
  assessReport,
  baselineKind,
  evaluate,
  summaryMarkdown,
  undetectedMutations,
} from "./mutation/report.ts";
export {
  budgetMilliseconds,
  command,
  remainingMilliseconds,
  strykerConfiguration,
  workerCount,
} from "./mutation/run.ts";

const script = fileURLToPath(import.meta.url);

type Report = Parameters<typeof assessReport>[0];
type StrykerOptions = ConstructorParameters<
  typeof import("@stryker-mutator/core").Stryker
>[0];
type Selection = ReturnType<typeof selectSnapshot>;
type RunSummary = Parameters<typeof summaryMarkdown>[0];
type MutationResult = RunSummary & {
  policy?: string;
  budgetMinutes?: number;
  baselineMs?: number;
  concurrency?: number;
  passed?: boolean;
};
interface MutationRun {
  root: string;
  selection: Selection;
  output: string;
  budgetMinutes?: unknown;
}

export function isEntryPoint(argvPath: string | undefined, scriptPath: string) {
  return Boolean(argvPath) && resolve(argvPath!) === scriptPath;
}

export async function runMutation({
  root,
  selection,
  output,
  budgetMinutes,
}: MutationRun) {
  const budgetMs = budgetMilliseconds(budgetMinutes);
  root = resolve(root);
  output = resolve(output);
  const ancestor = existingAncestor(output);
  output = resolve(realpathSync(ancestor), relative(ancestor, output));
  const outputRelative = relative(realpathSync(root), output);
  if (!outputRelative.startsWith("../") && !isAbsolute(outputRelative))
    throw new Error("Reports must be outside the source repository");
  if (existsSync(output) && readdirSync(output).length)
    throw new Error("Report directory must be empty");
  mkdirSync(output, { recursive: true });
  const { entries: snapshotEntries, ...metadata } = selection;
  const result: MutationResult = {
    ...metadata,
    policy:
      "80% killed / all mutants; invalid, timeout and infrastructure outcomes fail",
    coverage:
      "Native Node coverage per test file; subprocess-only coverage is unavailable",
    budgetMinutes: budgetMs / 60_000,
    status: "running",
  };
  const started = Date.now();
  const storage = mkdtempSync(join(tmpdir(), "mutation-run-"));
  const snapshot = join(storage, "snapshot");
  const remaining = () => remainingMilliseconds(budgetMs, started);
  try {
    if (!selection.files.length) {
      result.status = "no-targets";
      result.message = "No production mutation targets were selected";
      return result;
    }
    await exportSnapshot(
      root,
      { ...metadata, entries: snapshotEntries },
      snapshot,
    );
    // Install serially to avoid two pnpm processes competing with the test suite.
    for (const project of INSTALL_PROJECTS) {
      const directory = join(snapshot, project);
      const install = projectInstall(project);
      if (!existsSync(join(directory, install.lockfile))) {
        // A project with nothing to install needs no lockfile; one that
        // declares dependencies would otherwise fail later as a bad baseline.
        if (declaresDependencies(directory))
          throw new Error(
            `Snapshot project "${project}" declares dependencies but has no ${install.lockfile}`,
          );
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- bounded installs run serially to limit resource contention.
      await command(
        install.command,
        install.args,
        directory,
        remaining(),
        join(
          output,
          project === "." ? "install.log" : "coordinator-install.log",
        ),
      );
    }
    const outcomes = join(output, "baseline.json");
    const baselineStart = Date.now();
    try {
      await command(
        process.execPath,
        [script, "evaluate", "--output", outcomes],
        snapshot,
        Math.min(120_000, remaining()),
        join(output, "baseline.log"),
      );
    } catch (error) {
      throw new Error(
        `Clean test baseline failed; mutation testing stopped: ${(error as Error).message}`,
        { cause: error },
      );
    }
    result.baselineMs = Date.now() - baselineStart;
    const concurrency = workerCount(availableParallelism());
    result.concurrency = concurrency;
    const configuration = strykerConfiguration({
      files: selection.files,
      concurrency,
      reportPath: join(output, "mutations.json"),
      tempDirectory: join(storage, "stryker"),
    });
    const configPath = join(storage, "config.json");
    writeFileSync(configPath, JSON.stringify(configuration));
    await command(
      process.execPath,
      [script, "worker", "--config", configPath],
      snapshot,
      remaining(),
      join(output, "mutation.log"),
    );
    const report = JSON.parse(
      readFileSync(join(output, "mutations.json"), "utf8"),
    ) as Report;
    assertReportedFiles(report, selection.files);
    result.undetected = undetectedMutations(report);
    Object.assign(result, assessReport(report));
    result.status = result.passed ? "passed" : "failed";
    return result;
  } catch (error) {
    result.status = "error";
    result.message = (error as Error).message;
    return result;
  } finally {
    result.elapsedMs = Date.now() - started;
    writeFileSync(
      join(output, "summary.json"),
      JSON.stringify(result, null, 2) + "\n",
    );
    const summary = summaryMarkdown(result);
    writeFileSync(join(output, "summary.md"), summary);
    rmSync(storage, { recursive: true, force: true });
  }
}

export async function main(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), log = console.log } = {},
) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      base: { type: "string" },
      head: { type: "string" },
      comparison: { type: "string" },
      output: { type: "string" },
      config: { type: "string" },
      "budget-minutes": { type: "string" },
    },
  });
  if (positionals[0] === "evaluate")
    return (await evaluate(values.output!, { cwd })) === "passed" ? 0 : 1;
  if (positionals[0] === "worker") {
    const { Stryker } = await import("@stryker-mutator/core");
    const config = JSON.parse(
      readFileSync(values.config!, "utf8"),
    ) as StrykerOptions;
    config.plugins = [
      fileURLToPath(new URL("./mutation-node-runner.ts", import.meta.url)),
    ];
    await new Stryker(config).runMutationTest();
    return 0;
  }
  const root = git(cwd, "rev-parse", "--show-toplevel").toString().trim();
  const selection = selectSnapshot(root, {
    mode: positionals[0],
    paths: positionals.slice(1),
    cwd,
    ...values,
  });
  const output =
    values.output ?? mkdtempSync(join(tmpdir(), "mutation-report-"));
  const result = await runMutation({
    root,
    selection,
    output,
    budgetMinutes: values["budget-minutes"],
  });
  log(`Mutation gate: ${result.status}; report: ${output}`);
  if (result.message) log(result.message);
  return ["passed", "no-targets"].includes(result.status!) ? 0 : 1;
}

if (isEntryPoint(process.argv[1], script)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error((error as Error).message);
      process.exitCode = 1;
    },
  );
}
