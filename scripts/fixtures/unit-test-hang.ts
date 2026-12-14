import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

test("fixture never resolves", async () => {
  const primaryPidFile = process.env.UNIT_TEST_FIXTURE_PRIMARY_PID_FILE;
  if (primaryPidFile) writeFileSync(primaryPidFile, String(process.pid));
  const pidFile = process.env.UNIT_TEST_FIXTURE_PID_FILE;
  if (pidFile) {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        detached: true,
        stdio: "inherit",
      },
    );
    writeFileSync(pidFile, String(child.pid));
  }
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});
