import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gitChildEnv } from "../coordinator/git-env.mjs";

const script = fileURLToPath(import.meta.url);
const defaultBudgetMinutes = 30;

export function budgetMilliseconds(minutes = defaultBudgetMinutes) {
  const value = Number(minutes);
  if (!Number.isInteger(value) || value < 1 || value > 360)
    throw new Error("--budget-minutes must be a whole number from 1 to 360");
  return value * 60_000;
}

function git(root, ...args) {
  return execFileSync("git", args, {
    cwd: root,
    env: gitChildEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function parseEntries(text, fromTree) {
  return text
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode, second, third] = entry.slice(0, tab).split(" ");
      if (!fromTree && third !== "0")
        throw new Error("Resolve index conflicts before mutation testing");
      return {
        mode,
        oid: fromTree ? third : second,
        path: entry.slice(tab + 1),
      };
    });
}

function entries(root, revision) {
  return parseEntries(
    git(
      root,
      ...(revision
        ? ["ls-tree", "-rz", "--full-tree", revision]
        : ["ls-files", "--stage", "-z"])
    ).toString(),
    Boolean(revision)
  );
}

// Test machinery that only runs inside test runs; named explicitly, not globbed.
const mutationRunnerFiles = new Set([
  "scripts/mutation-node-runner.mjs",
  "scripts/mutation-node-preload.mjs",
  "scripts/mutation-node-reporter.mjs",
]);

export function eligible(path) {
  return (
    !mutationRunnerFiles.has(path) &&
    /^(coordinator|scripts)\/[\s\S]+\.(mjs|ts)$/.test(path) &&
    !/\.(test|spec)\.(mjs|ts)$|\.d\.ts$/.test(path) &&
    !/(^|\/)(fixtures?|test-support|tests?|__tests__|diagnostics|generated|node_modules|dist|build|coverage|reports)(\/|$)/.test(
      path
    )
  );
}

export function assertIndexUnchanged(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error("Index changed during selection; retry mutation testing");
}

function snapshotDigest(snapshotEntries) {
  return createHash("sha256")
    .update(JSON.stringify(snapshotEntries))
    .digest("hex");
}

const globCharacters = /[*?[\]{}]/;

// Explicit paths are validated, never filtered: every rejected path is named.
function explicitFiles(root, cwd, paths, snapshotEntries) {
  if (!paths?.length)
    throw new Error("paths mode requires at least one path argument");
  const realRoot = realpathSync(root);
  const realCwd = realpathSync(cwd);
  const byPath = new Map(snapshotEntries.map((entry) => [entry.path, entry]));
  const problems = [];
  const files = new Set();
  for (const given of paths) {
    const absolute = resolve(realCwd, given);
    // Resolve symlinks in the directories only: a tracked symlink must stay visible.
    const ancestor = existingAncestor(dirname(absolute));
    const normalized = relative(
      realRoot,
      join(realpathSync(ancestor), relative(ancestor, absolute))
    );
    const reject = (reason) => problems.push(`${reason}: ${given}`);
    if (globCharacters.test(given))
      reject("glob patterns are not supported, name each file");
    else if (
      !normalized ||
      normalized.startsWith("../") ||
      normalized === ".." ||
      isAbsolute(normalized)
    )
      reject("outside the repository");
    else if (!eligible(normalized)) reject("ineligible, not a mutation target");
    else if (!byPath.has(normalized)) reject("missing at HEAD");
    else if (!["100644", "100755"].includes(byPath.get(normalized).mode))
      reject("not a regular file at HEAD");
    else files.add(normalized);
  }
  if (problems.length)
    throw new Error(`Cannot mutate the given paths:\n${problems.join("\n")}`);
  return [...files].sort();
}

export function selectSnapshot(
  root,
  { mode, base, head, comparison, paths, cwd = root }
) {
  if (mode !== "paths" && paths?.length)
    throw new Error("Only paths mode accepts path arguments");
  if (mode === "paths" && base)
    throw new Error("paths mode does not accept --base");
  if (mode === "paths" && comparison)
    throw new Error("paths mode does not accept --comparison");
  if (
    mode === "diff" &&
    git(root, "rev-parse", "--is-shallow-repository").toString().trim() ===
      "true"
  )
    throw new Error(
      "Diff mutation testing requires full history; fetch with --unshallow first"
    );
  if (!["staged", "diff", "paths"].includes(mode))
    throw new Error("Choose staged, diff or paths mode explicitly");
  const assessedCommit = git(
    root,
    "rev-parse",
    "--verify",
    `${head ?? "HEAD"}^{commit}`
  )
    .toString()
    .trim();
  let comparisonBase = mode === "paths" ? null : assessedCommit;
  comparison ??= "merge-base";
  if (mode === "diff") {
    if (!base || !head)
      throw new Error("diff requires explicit --base and --head commits");
    if (!["merge-base", "direct"].includes(comparison))
      throw new Error("Unknown comparison mode");
    const resolvedBase = git(root, "rev-parse", "--verify", `${base}^{commit}`)
      .toString()
      .trim();
    comparisonBase =
      comparison === "merge-base"
        ? git(root, "merge-base", resolvedBase, assessedCommit)
            .toString()
            .trim()
        : resolvedBase;
  }
  const snapshotEntries = entries(
    root,
    mode === "staged" ? undefined : assessedCommit
  );
  if (mode === "paths") {
    const files = explicitFiles(root, cwd, paths, snapshotEntries);
    return {
      mode,
      assessedCommit,
      comparisonBase,
      comparison: "none",
      snapshotDigest: snapshotDigest(snapshotEntries),
      paths: files,
      files,
      entries: snapshotEntries,
    };
  }
  const changed = git(
    root,
    "diff",
    "--no-ext-diff",
    "--no-renames",
    "--name-only",
    "--diff-filter=AM",
    "-z",
    ...(mode === "staged"
      ? ["--cached", assessedCommit]
      : [comparisonBase, assessedCommit]),
    "--"
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  if (mode === "staged") assertIndexUnchanged(snapshotEntries, entries(root));
  const files = changed.filter(eligible).sort();
  return {
    mode,
    assessedCommit,
    comparisonBase,
    comparison: mode === "staged" ? "index" : comparison,
    snapshotDigest: snapshotDigest(snapshotEntries),
    files,
    entries: snapshotEntries,
  };
}

export async function exportSnapshot(root, selection, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entry of selection.entries) {
    const path = resolve(destination, entry.path);
    const local = relative(destination, path);
    if (
      local.startsWith("../") ||
      isAbsolute(local) ||
      entry.path.includes("\\") ||
      !["100644", "100755"].includes(entry.mode)
    ) {
      throw new Error(
        `Unsupported snapshot entry: ${JSON.stringify(entry.path)} (${entry.mode})`
      );
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, git(root, "cat-file", "blob", entry.oid), {
      mode: entry.mode === "100755" ? 0o755 : 0o644,
    });
  }
  git(destination, "init", "-q", "--template=");
  git(destination, "add", "--force", "--all");
  git(
    destination,
    "-c",
    "user.name=Mutation snapshot",
    "-c",
    "user.email=mutation@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "test: snapshot mutation inputs"
  );
}

export function assessReport(report) {
  const counts = {
    killed: 0,
    survived: 0,
    uncovered: 0,
    invalid: 0,
    timedOut: 0,
    infrastructure: 0,
  };
  const categories = {
    Killed: "killed",
    Survived: "survived",
    NoCoverage: "uncovered",
    CompileError: "invalid",
    Timeout: "timedOut",
  };
  for (const file of Object.values(report.files)) {
    for (const mutant of file.mutants)
      counts[categories[mutant.status] ?? "infrastructure"]++;
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const score = total ? (100 * counts.killed) / total : 0;
  return {
    ...counts,
    total,
    score,
    passed:
      total > 0 &&
      score >= 80 &&
      counts.invalid === 0 &&
      counts.timedOut === 0 &&
      counts.infrastructure === 0,
  };
}

export async function evaluate(output, { cwd, sink = process } = {}) {
  const child = spawn("npm", ["run", "test:unit"], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (chunk) => {
    text += chunk;
    sink.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => {
    text += chunk;
    sink.stderr.write(chunk);
  });
  const { code, signal } = await new Promise((done) => {
    child.on("error", () => done({ code: null, signal: "spawn-error" }));
    child.on("close", (exitCode, exitSignal) =>
      done({ code: exitCode, signal: exitSignal })
    );
  });
  const kind = baselineKind(text, code, signal);
  writeFileSync(output, JSON.stringify({ kind }) + "\n");
  return kind;
}

// Accept a native TAP summary or the repository's tests-only summary reporter.
export function baselineKind(text, code, signal) {
  const summary =
    /^tests (\d+) · pass (\d+) · fail (\d+) · skipped \d+ · todo \d+(?: · cancelled (\d+))?$/m.exec(
      text
    ) ??
    /^# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)/m.exec(
      text
    );
  const valid =
    !signal &&
    summary &&
    Number(summary[1]) > 0 &&
    Number(summary[4] ?? 0) === 0;
  return valid &&
    code === 0 &&
    Number(summary[2]) > 0 &&
    Number(summary[3]) === 0
    ? "passed"
    : valid && code === 1 && Number(summary[3]) > 0
      ? "test-failure"
      : "infrastructure";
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

export function assertReportedFiles(report, selected) {
  const reported = Object.keys(report.files);
  if (
    reported.some((path) => !selected.includes(path)) ||
    selected.some((path) => !reported.includes(path))
  ) {
    throw new Error(
      "Mutation report target files differ from the selected files"
    );
  }
}

export function undetectedMutations(report) {
  return Object.entries(report.files).flatMap(([path, file]) =>
    file.mutants
      .filter((mutant) => ["Survived", "NoCoverage"].includes(mutant.status))
      .map((mutant) => ({
        path,
        id: mutant.id,
        status: mutant.status,
        location: mutant.location,
        replacement: mutant.replacement,
      }))
  );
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

export function summaryMarkdown(result) {
  const outcome =
    result.message ??
    `Score: ${result.score?.toFixed(2)}%; killed ${result.killed}, survived ${result.survived}, uncovered ${result.uncovered}, invalid ${result.invalid}, timed out ${result.timedOut}, infrastructure ${result.infrastructure}.`;
  const mode = result.mode ? `Mode: ${result.mode}\n` : "";
  const paths = result.paths
    ? `Explicit paths: ${JSON.stringify(result.paths)}\n`
    : "";
  return `Mutation gate: ${result.status}\n\n${mode}Assessed commit: ${result.assessedCommit}\nComparison base: ${result.comparisonBase ?? "none"}\nSnapshot SHA-256: ${result.snapshotDigest}\n${paths}\nSelected files: ${JSON.stringify(result.files)}\n\n${outcome}\n\nCoverage: ${result.coverage}\nElapsed: ${result.elapsedMs}ms\n\nSurviving/uncovered mutations (first 20; full detail in mutations.json):\n\n\`\`\`json\n${JSON.stringify(result.undetected?.slice(0, 20) ?? [], null, 2)}\n\`\`\`\n`;
}

export function existingAncestor(path) {
  if (existsSync(path)) return path;
  const parent = dirname(path);
  return parent === path ? path : existingAncestor(parent);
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
