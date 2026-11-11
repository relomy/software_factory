import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";

const [command, ...args] = process.argv.slice(2);
if (
  !command ||
  !process.env.RUNNER_TEMP ||
  !isAbsolute(process.env.RUNNER_TEMP)
) {
  console.error("RUNNER_TEMP must be absolute and a command is required");
  process.exitCode = 2;
} else {
  const temporary = mkdtempSync(join(process.env.RUNNER_TEMP, "product-ci-"));
  const child = spawn(command, args, {
    detached: true,
    stdio: "inherit",
    cwd: temporary,
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
  });
  let interrupted;
  let escalation;
  const killGroup = (signal) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const interrupt = (signal) => {
    if (interrupted) return;
    interrupted = signal;
    killGroup("SIGTERM");
    escalation = setTimeout(() => killGroup("SIGKILL"), 1000);
  };
  process.on("SIGINT", () => interrupt("SIGINT"));
  process.on("SIGTERM", () => interrupt("SIGTERM"));
  const deadline = setTimeout(() => interrupt("SIGTERM"), 10 * 60 * 1000);
  child.on("error", (error) => console.error(error.message));
  child.on("close", (code, signal) => {
    clearTimeout(deadline);
    clearTimeout(escalation);
    killGroup("SIGKILL");
    rmSync(temporary, { recursive: true, force: true });
    process.exitCode = interrupted
      ? 128 + constants.signals[interrupted]
      : signal
        ? 128 + constants.signals[signal]
        : (code ?? 1);
  });
}
