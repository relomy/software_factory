import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";

// The dedicated CI runner executes one job at a time. This namespace contains
// only disposable CI data, never runner installation, checkout or model state.
const [command, ...args] = process.argv.slice(2);
if (
  !command ||
  !process.env.RUNNER_TEMP ||
  !isAbsolute(process.env.RUNNER_TEMP)
) {
  console.error(
    "Usage: RUNNER_TEMP=<absolute runner temp> node scripts/run-ci.mjs <command> [args...]"
  );
  process.exitCode = 2;
} else {
  const root = join(process.env.RUNNER_TEMP, "software-factory-ci");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const temporary = mkdtempSync(join(root, "task-"));
  const child = spawn(command, args, {
    detached: true,
    stdio: "inherit",
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
  });
  let interrupted;
  let timer;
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
    // Finish inside Actions' 7.5 second SIGINT grace period, even if a child
    // ignores termination. The runner remains the final process-tree backstop.
    timer = setTimeout(() => killGroup("SIGKILL"), 1000);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  child.on("error", (error) => console.error(error.message));
  child.on("close", (code, signal) => {
    clearTimeout(timer);
    killGroup("SIGKILL");
    rmSync(temporary, { recursive: true, force: true });
    process.exitCode = interrupted
      ? 128 + constants.signals[interrupted]
      : signal
        ? 128 + constants.signals[signal]
        : (code ?? 1);
  });
}
