import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { gitChildEnv } from "../../coordinator/git-env.ts";

const defaultBudgetMinutes = 30;

export function budgetMilliseconds(minutes: unknown = defaultBudgetMinutes) {
  const value = Number(minutes);
  if (!Number.isInteger(value) || value < 1 || value > 360)
    throw new Error("--budget-minutes must be a whole number from 1 to 360");
  return value * 60_000;
}

export async function command(
  program: string,
  args: string[],
  cwd: string,
  milliseconds: number,
  log: string,
) {
  await new Promise<void>((resolveCommand, reject) => {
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
    const append = (chunk: Buffer | string) => {
      output = (output + chunk).slice(-1_000_000);
      writeFileSync(log, output);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let expired = false;
    const stop = () => {
      expired = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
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
            `${program} ${args.join(" ")} ${expired ? "exceeded runtime budget" : `failed (${signal ?? code})`}; see ${log}`,
          ),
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
}: {
  files: string[];
  concurrency: number;
  reportPath: string;
  tempDirectory: string;
}) {
  return {
    mutate: files.map((path) =>
      path.replace(/[*?[\]{}()]/g, (character) => `[${character}]`),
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

export function remainingMilliseconds(
  budgetMs: number,
  started: number,
  now = Date.now(),
) {
  const ms = budgetMs - (now - started);
  if (ms <= 0)
    throw new Error(
      `Mutation run exceeded its ${budgetMs / 60_000}-minute runtime budget`,
    );
  return ms;
}

export function workerCount(cores: number) {
  // Mutant timeouts assume uncontended tests: use at most half the cores.
  return Math.min(4, Math.max(1, cores >> 1));
}
