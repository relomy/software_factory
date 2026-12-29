import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { declareFactoryPlugin, PluginKind } from "@stryker-mutator/api/plugin";
import { toMutantRunResult } from "@stryker-mutator/api/test-runner";
import type {
  DryRunResult,
  TestRunner,
} from "@stryker-mutator/api/test-runner";
import type { CoverageData, MutantCoverage } from "@stryker-mutator/api/core";
import { gitChildEnv } from "../coordinator/git-env.ts";
import {
  isolatedRootParent,
  ROOT_PREFIX,
  writeTestGitConfig,
} from "./run-unit-tests.ts";

const reporter = fileURLToPath(
  new URL("./mutation-node-reporter.ts", import.meta.url),
);
const preload = fileURLToPath(
  new URL("./mutation-node-preload.ts", import.meta.url),
);

// One line of the reporter: a test file summary, or the run total (no file).
interface NativeSummary {
  file?: string;
  duration_ms: number;
  counts: { tests: number; passed: number; failed: number; cancelled: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A coverage record maps each mutant id to the number of times it was hit. Writer: mutation-node-preload.ts writes `{ file, coverage }` for each test file when its process exits.
const isCoverageData = (value: unknown): value is CoverageData =>
  isRecord(value) &&
  Object.values(value).every((hits) => typeof hits === "number");

// Writer: mutation-node-reporter.ts prints each `test:summary` event of Node's test runner as one JSON line (`file` when the
// summary is of one file, `duration_ms`, `counts`).
const isNativeSummary = (value: unknown): value is NativeSummary => {
  if (!isRecord(value) || !isRecord(value.counts)) return false;
  const { file, duration_ms: duration, counts } = value;
  return (
    (file === undefined || typeof file === "string") &&
    typeof duration === "number" &&
    ["tests", "passed", "failed", "cancelled"].every(
      (key) => typeof counts[key] === "number",
    )
  );
};

interface NativeTest {
  id: string;
  name: string;
  fileName: string;
  timeSpentMs: number;
  status: 0 | 1 | 2;
}

type RunResult =
  | { status: "error"; errorMessage: string; tests?: undefined }
  | {
      status: "complete";
      tests: NativeTest[];
      mutantCoverage?: MutantCoverage;
    };

// Native Node isolates test files in workers and reports their actual outcomes.
// Coverage scopes mutant evaluation by observed test-file hits, never filenames.
export class NativeNodeRunner {
  declare root: string;
  declare spawnProcess: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => ChildProcess;
  // Set by init(), which Stryker calls before any run.
  declare files: string[];
  declare durations?: Map<string, number>;
  declare child?: ChildProcess;

  constructor({
    root,
    spawnProcess,
  }: {
    root: string;
    spawnProcess: NativeNodeRunner["spawnProcess"];
  }) {
    this.root = root;
    this.spawnProcess = spawnProcess;
  }

  capabilities() {
    return { reloadEnvironment: true };
  }
  async init() {
    this.files = ["coordinator", "scripts"].flatMap((directory) => {
      const path = join(this.root, directory);
      return existsSync(path)
        ? readdirSync(path)
            .filter((file) => /\.test\.(mjs|ts)$/.test(file))
            .map((file) => join(path, file))
        : [];
    });
  }
  // Each run is its own process group, so the native runner's per-file
  // workers and anything they spawned die with it.
  async dispose() {
    this.stop();
  }
  stop() {
    if (!this.child?.pid) return;
    try {
      process.kill(-this.child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  async dryRun() {
    const result = await this.run(this.files);
    this.durations = new Map(
      (result.tests ?? []).map((test) => [test.fileName, test.timeSpentMs]),
    );
    return result;
  }
  // Test files run one at a time, fastest first, and stop at the first failure:
  // a killed mutant need not pay for the remaining covering files.
  async mutantRun({
    activeMutant,
    testFilter,
  }: {
    activeMutant: { id: string };
    testFilter?: string[];
  }) {
    const files = [...(testFilter ?? this.files)].sort(
      (a, b) => (this.durations?.get(a) ?? 0) - (this.durations?.get(b) ?? 0),
    );
    const tests: NativeTest[] = [];
    for (const file of files) {
      // oxlint-disable-next-line no-await-in-loop -- bail-on-first-failure requires sequential test files.
      const result = await this.run([file], activeMutant.id);
      if (result.status !== "complete")
        return toMutantRunResult(result as DryRunResult);
      tests.push(...result.tests);
      if (result.tests.some((test) => test.status === 1)) break;
    }
    return toMutantRunResult({ status: "complete", tests } as DryRunResult);
  }

  async run(files: string[], activeMutant?: string): Promise<RunResult> {
    const storage = mkdtempSync(join(tmpdir(), "mutation-coverage-"));
    let isolated: string | undefined;
    try {
      if (!files.length)
        return {
          status: "error",
          errorMessage: "No native test files selected",
        };
      // Fixtures keep writer App keys under HOME, and the key guard rejects
      // /tmp, so the tests do not inherit the caller's HOME or TMPDIR. The
      // prefix lets a later unit run remove a root a killed runner left.
      isolated = mkdtempSync(join(isolatedRootParent(), ROOT_PREFIX));
      const home = join(isolated, "home");
      const temporary = join(isolated, "tmp");
      mkdirSync(home);
      mkdirSync(temporary);
      const env: NodeJS.ProcessEnv = {
        ...gitChildEnv(),
        GIT_CONFIG_GLOBAL: writeTestGitConfig(isolated),
        HOME: home,
        TEMP: temporary,
        TMP: temporary,
        TMPDIR: temporary,
      };
      delete env.NODE_TEST_CONTEXT;
      delete env["__STRYKER_ACTIVE_MUTANT__"];
      if (activeMutant !== undefined)
        env["__STRYKER_ACTIVE_MUTANT__"] = activeMutant;
      env.MUTATION_COVERAGE_DIRECTORY = storage;
      env.MUTATION_RUNNER_PID = String(process.pid);
      const child = this.spawnProcess(
        process.execPath,
        [
          "--test",
          `--test-reporter=${reporter}`,
          `--import=${preload}`,
          "--",
          ...files,
        ],
        {
          cwd: this.root,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      this.child = child;
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        stdout += chunk;
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk).slice(-16_384);
      });
      const { code, signal } = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((done, reject) => {
        child.once("error", reject);
        child.once("close", (exitCode, exitSignal) =>
          done({ code: exitCode, signal: exitSignal }),
        );
      });
      this.child = undefined;
      const summaries: NativeSummary[] = [];
      for (const line of stdout.trim().split("\n").filter(Boolean)) {
        const summary: unknown = JSON.parse(line);
        if (!isNativeSummary(summary))
          return {
            status: "error",
            errorMessage: `Native test reporter wrote an unrecognized summary: ${line}`,
          };
        summaries.push(summary);
      }
      const total = summaries.find((item) => !item.file);
      const byFile = summaries.filter((item) => item.file);
      if (
        signal ||
        !total ||
        !total.counts.tests ||
        total.counts.cancelled ||
        (code !== 0 && code !== 1) ||
        (code === 1 && !total.counts.failed) ||
        (code === 0 && total.counts.failed) ||
        byFile.length !== files.length
      ) {
        return {
          status: "error",
          errorMessage: `Native test infrastructure failed (${signal ?? code}): ${stderr}`,
        };
      }
      const coverage: MutantCoverage = { static: {}, perTest: {} };
      for (const filename of readdirSync(storage)) {
        const record: unknown = JSON.parse(
          readFileSync(join(storage, filename), "utf8"),
        );
        if (
          isRecord(record) &&
          typeof record.file === "string" &&
          isCoverageData(record.coverage) &&
          files.includes(record.file)
        )
          coverage.perTest[record.file] = record.coverage;
      }
      const unrecorded = files.filter((file) => !coverage.perTest[file]);
      if (activeMutant === undefined && unrecorded.length)
        return {
          status: "error",
          errorMessage: `Missing native test-file coverage records: ${unrecorded.join(", ")}`,
        };
      return {
        status: "complete",
        tests: byFile.map((item) => ({
          id: resolve(item.file!),
          name: resolve(item.file!),
          fileName: resolve(item.file!),
          timeSpentMs: item.duration_ms,
          status: item.counts.failed ? 1 : item.counts.passed ? 0 : 2,
        })),
        mutantCoverage: coverage,
      };
    } catch (error) {
      return { status: "error", errorMessage: (error as Error).message };
    } finally {
      rmSync(storage, { recursive: true, force: true });
      if (isolated) rmSync(isolated, { recursive: true, force: true });
    }
  }
}

function createNativeNodeRunner() {
  return new NativeNodeRunner({
    root: process.cwd(),
    spawnProcess: spawn,
  }) as TestRunner;
}
export const strykerPlugins = [
  declareFactoryPlugin(
    PluginKind.TestRunner,
    "native-node",
    createNativeNodeRunner,
  ),
];
