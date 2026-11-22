import { spawn } from "node:child_process";
import {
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
import { gitChildEnv } from "../coordinator/git-env.mjs";

const reporter = fileURLToPath(
  new URL("./mutation-node-reporter.mjs", import.meta.url)
);
const preload = fileURLToPath(
  new URL("./mutation-node-preload.mjs", import.meta.url)
);

// Native Node isolates test files in workers and reports their actual outcomes.
// Coverage scopes mutant evaluation by observed test-file hits, never filenames.
export class NativeNodeRunner {
  constructor({ root, spawnProcess }) {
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
      if (error.code !== "ESRCH") throw error;
    }
  }
  async dryRun() {
    const result = await this.run(this.files);
    this.durations = new Map(
      (result.tests ?? []).map((test) => [test.fileName, test.timeSpentMs])
    );
    return result;
  }
  // Test files run one at a time, fastest first, and stop at the first failure:
  // a killed mutant need not pay for the remaining covering files.
  async mutantRun({ activeMutant, testFilter }) {
    const files = [...(testFilter ?? this.files)].sort(
      (a, b) => (this.durations?.get(a) ?? 0) - (this.durations?.get(b) ?? 0)
    );
    const tests = [];
    for (const file of files) {
      // oxlint-disable-next-line no-await-in-loop -- bail-on-first-failure requires sequential test files.
      const result = await this.run([file], activeMutant.id);
      if (result.status !== "complete") return toMutantRunResult(result);
      tests.push(...result.tests);
      if (result.tests.some((test) => test.status === 1)) break;
    }
    return toMutantRunResult({ status: "complete", tests });
  }

  async run(files, activeMutant) {
    const storage = mkdtempSync(join(tmpdir(), "mutation-coverage-"));
    try {
      if (!files.length)
        return {
          status: "error",
          errorMessage: "No native test files selected",
        };
      const env = gitChildEnv();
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
        }
      );
      this.child = child;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-16_384);
      });
      const { code, signal } = await new Promise((done, reject) => {
        child.once("error", reject);
        child.once("close", (exitCode, exitSignal) =>
          done({ code: exitCode, signal: exitSignal })
        );
      });
      this.child = undefined;
      const summaries = stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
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
      const coverage = { static: {}, perTest: {} };
      for (const filename of readdirSync(storage)) {
        const record = JSON.parse(
          readFileSync(join(storage, filename), "utf8")
        );
        if (files.includes(record.file))
          coverage.perTest[record.file] = record.coverage;
      }
      if (
        activeMutant === undefined &&
        files.some((file) => !coverage.perTest[file])
      )
        return {
          status: "error",
          errorMessage: "Missing native test-file coverage records",
        };
      return {
        status: "complete",
        tests: byFile.map((item) => ({
          id: resolve(item.file),
          name: resolve(item.file),
          fileName: resolve(item.file),
          timeSpentMs: item.duration_ms,
          status: item.counts.failed ? 1 : item.counts.passed ? 0 : 2,
        })),
        mutantCoverage: coverage,
      };
    } catch (error) {
      return { status: "error", errorMessage: error.message };
    } finally {
      rmSync(storage, { recursive: true, force: true });
    }
  }
}

function createNativeNodeRunner() {
  return new NativeNodeRunner({ root: process.cwd(), spawnProcess: spawn });
}
export const strykerPlugins = [
  declareFactoryPlugin(
    PluginKind.TestRunner,
    "native-node",
    createNativeNodeRunner
  ),
];
