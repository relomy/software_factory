import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Only the coverage this preload reads.
interface StrykerGlobal {
  __stryker__: { mutantCoverage?: { static?: unknown } };
}

// Stryker's instrumentation records hits in this namespace. Only native test
// workers record coverage; spawned application processes are not test files.
(globalThis as typeof globalThis & StrykerGlobal)["__stryker__"] = {};
if (process.env.MUTATION_COVERAGE_DIRECTORY && process.env.NODE_TEST_CONTEXT) {
  // Not the process ID alone: a full run starts enough processes to reuse one.
  const destination = join(
    process.env.MUTATION_COVERAGE_DIRECTORY,
    `${process.pid}-${randomUUID()}.json`,
  );
  process.once("exit", () => {
    writeFileSync(
      destination,
      JSON.stringify({
        file: process.argv[1],
        coverage:
          (globalThis as typeof globalThis & StrykerGlobal)["__stryker__"]
            .mutantCoverage?.static ?? {},
      }),
    );
  });
}

// Orphan guard: Stryker may SIGKILL the runner, which cannot clean up after
// itself. Native test processes then notice it is gone and exit on their own.
const runnerPid = Number(process.env.MUTATION_RUNNER_PID);
if (Number.isInteger(runnerPid) && runnerPid > 0) {
  setInterval(() => {
    try {
      process.kill(runnerPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        process.kill(process.pid, "SIGKILL");
    }
  }, 500).unref();
}
