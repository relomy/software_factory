import { spawn } from "node:child_process";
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
import { gitChildEnv } from "../coordinator/git-env.mjs";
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

const script = fileURLToPath(import.meta.url);
const defaultBudgetMinutes = 30;

export function budgetMilliseconds(minutes = defaultBudgetMinutes) {
  const value = Number(minutes);
  if (!Number.isInteger(value) || value < 1 || value > 360)
    throw new Error("--budget-minutes must be a whole number from 1 to 360");
  return value * 60_000;
}

export async function command(program, args, cwd, milliseconds, log) {
  await new Promise((resolveCommand, reject) => {
    const env = gitChildEnv();
    delete env.NODE_TEST_CONTEXT;
    delete env["__STRYKER_ACTIVE_MUTANT__"];
    const child = spawn(program, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk) => {
      output = (output + chunk).slice(-1_000_000);
      writeFileSync(log, output);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let expired = false;
    const stop = () => {
      expired = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") reject(error);
      }
    };
    // The pipes keep the event loop alive while the child runs; the deadline must not.
    const timer = setTimeout(stop, milliseconds).unref();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    child.on("error", (error) => {
      clearTimeout(timer);
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
      if (expired || code !== 0)
        reject(
          new Error(
            `${program} ${args.join(" ")} ${expired ? "exceeded runtime budget" : `failed (${signal ?? code})`}; see ${log}`
          )
        );
      else resolveCommand();
    });
  });
}

export function strykerConfiguration({
  files,
  concurrency,
  reportPath,
  tempDirectory,
}) {
  return {
    mutate: files.map((path) =>
      path.replace(/[*?[\]{}()]/g, (character) => `[${character}]`)
    ),
    testRunner: "native-node",
    coverageAnalysis: "perTest",
    concurrency,
    inPlace: true,
    disableTypeChecks: false,
    timeoutMS: 5000,
    timeoutFactor: 1.5,
    dryRunTimeoutMinutes: 10,
    reporters: ["clear-text", "progress-append-only", "json"],
    jsonReporter: { fileName: reportPath },
    thresholds: { high: 80, low: 80, break: 0 },
    tempDirName: tempDirectory,
    cleanTempDir: "always",
  };
}

export function remainingMilliseconds(budgetMs, started, now = Date.now()) {
  const ms = budgetMs - (now - started);
  if (ms <= 0)
    throw new Error(
      `Mutation run exceeded its ${budgetMs / 60_000}-minute runtime budget`
    );
  return ms;
}

export function workerCount(cores) {
  // Mutant timeouts assume uncontended tests: use at most half the cores.
  return Math.min(4, Math.max(1, cores >> 1));
}

export function isEntryPoint(argvPath, scriptPath) {
  return Boolean(argvPath) && resolve(argvPath) === scriptPath;
}

export async function runMutation({ root, selection, output, budgetMinutes }) {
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
  const result = {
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
      snapshot
    );
    // Install serially to avoid two npm processes competing with the test suite.
    for (const directory of [snapshot, join(snapshot, "coordinator")]) {
      if (existsSync(join(directory, "package-lock.json"))) {
        // oxlint-disable-next-line no-await-in-loop -- bounded installs run serially to limit resource contention.
        await command(
          "npm",
          ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
          directory,
          remaining(),
          join(
            output,
            directory === snapshot ? "install.log" : "coordinator-install.log"
          )
        );
      }
    }
    const outcomes = join(output, "baseline.json");
    const baselineStart = Date.now();
    try {
      await command(
        process.execPath,
        [script, "evaluate", "--output", outcomes],
        snapshot,
        Math.min(120_000, remaining()),
        join(output, "baseline.log")
      );
    } catch (error) {
      throw new Error(
        `Clean test baseline failed; mutation testing stopped: ${error.message}`,
        { cause: error }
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
      join(output, "mutation.log")
    );
    const report = JSON.parse(
      readFileSync(join(output, "mutations.json"), "utf8")
    );
    assertReportedFiles(report, selection.files);
    result.undetected = undetectedMutations(report);
    Object.assign(result, assessReport(report));
    result.status = result.passed ? "passed" : "failed";
    return result;
  } catch (error) {
    result.status = "error";
    result.message = error.message;
    return result;
  } finally {
    result.elapsedMs = Date.now() - started;
    writeFileSync(
      join(output, "summary.json"),
      JSON.stringify(result, null, 2) + "\n"
    );
    const summary = summaryMarkdown(result);
    writeFileSync(join(output, "summary.md"), summary);
    rmSync(storage, { recursive: true, force: true });
  }
}

export async function main(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), log = console.log } = {}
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
    return (await evaluate(values.output, { cwd })) === "passed" ? 0 : 1;
  if (positionals[0] === "worker") {
    const { Stryker } = await import("@stryker-mutator/core");
    const config = JSON.parse(readFileSync(values.config, "utf8"));
    config.plugins = [
      fileURLToPath(new URL("./mutation-node-runner.mjs", import.meta.url)),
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
  return ["passed", "no-targets"].includes(result.status) ? 0 : 1;
}

if (isEntryPoint(process.argv[1], script)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 1;
    }
  );
}
