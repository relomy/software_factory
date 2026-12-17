import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { childEnv } from "../test-support/child-env.ts";

// UNIT_TEST_FIXTURE_MODE=pass or fail ends the test after spawning the child,
// so a run can finish normally with the child still alive.
test("fixture never resolves", async () => {
  const primaryPidFile = process.env.UNIT_TEST_FIXTURE_PRIMARY_PID_FILE;
  if (primaryPidFile) writeFileSync(primaryPidFile, String(process.pid));
  const pidFile = process.env.UNIT_TEST_FIXTURE_PID_FILE;
  const mode = process.env.UNIT_TEST_FIXTURE_MODE;
  if (pidFile) {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        // detached puts the child in its own process group, which is what the
        // runner's cleanup has to reach beyond the test's group.
        detached: true,
        // UNIT_TEST_FIXTURE_REBUILT_ENV=1 spawns with an environment rebuilt
        // from a few variables, as a test that isolates its child would.
        ...(process.env.UNIT_TEST_FIXTURE_REBUILT_ENV === "1" && {
          env: childEnv({ PATH: process.env.PATH }),
        }),
        stdio: mode === undefined ? "inherit" : "ignore",
      },
    );
    writeFileSync(pidFile, String(child.pid));
    if (mode !== undefined) child.unref();
  }
  if (mode === "pass") return;
  if (mode === "fail") throw new Error("fixture fails with its child alive");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
