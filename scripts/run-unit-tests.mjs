import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const reporter = fileURLToPath(
  new URL("./test-summary-reporter.mjs", import.meta.url)
);

// The incident baseline took 71 s (slowest passing test 12.9 s).
// File barriers can legitimately wait 60 s, so leave room for setup and cleanup.
export async function runUnitTests(
  files,
  {
    testTimeoutMs = 90_000,
    suiteTimeoutMs = 300_000,
    listProcesses = listProcessTable,
  } = {}
) {
  const root = mkdtempSync(join(tmpdir(), "factory-unit-tests-"));
  const temporary = join(root, "tmp");
  const home = join(root, "home");
  let deadline;
  try {
    mkdirSync(temporary);
    mkdirSync(home);
    const runner = spawn(
      process.execPath,
      [
        "--test",
        `--test-timeout=${testTimeoutMs}`,
        "--test-reporter=dot",
        "--test-reporter-destination=stdout",
        `--test-reporter=${reporter}`,
        "--test-reporter-destination=stdout",
        ...files,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          TEMP: temporary,
          TMP: temporary,
          TMPDIR: temporary,
        },
        detached: true,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
      }
    );
    const activeFiles = new Set();
    runner.on("message", ({ file, active }) => {
      if (active) activeFiles.add(file);
      else activeFiles.delete(file);
    });

    let stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      try {
        killTestTree(runner.pid, listProcesses);
      } catch (error) {
        console.error(`Unit suite cleanup failed: ${error.message}`);
      }
    }

    deadline = setTimeout(() => {
      const running = [...activeFiles]
        .map((file) => relative(process.cwd(), file))
        .sort();
      console.error(
        `\nUnit suite exceeded ${suiteTimeoutMs} ms. Still running: ${running.join(", ") || "(no test files reported)"}`
      );
      stop();
    }, suiteTimeoutMs);

    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const [status] = await once(runner, "close");
      return stopped ? 1 : (status ?? 1);
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  } finally {
    clearTimeout(deadline);
    rmSync(root, { recursive: true, force: true });
  }
}

function listProcessTable() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
    timeout: 1000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function killTestTree(pid, listProcesses) {
  if (pid === undefined) return;
  try {
    // Include fixture subprocesses that created their own process group.
    let output;
    try {
      output = listProcesses();
    } catch (error) {
      console.error(
        `Unit suite process tree walk skipped: ${error.message.trim().split("\n")[0]}`
      );
      return;
    }
    const children = new Map();
    for (const line of output.trim().split("\n")) {
      const [child, parent, group] = line.trim().split(/\s+/).map(Number);
      const siblings = children.get(parent) ?? [];
      siblings.push({ child, group });
      children.set(parent, siblings);
    }
    const groups = new Set();
    const descendants = [pid];
    for (const parent of descendants) {
      for (const { child, group } of children.get(parent) ?? []) {
        descendants.push(child);
        if (group !== pid) groups.add(group);
      }
    }
    for (const group of groups) killGroup(group);
  } finally {
    killGroup(pid);
  }
}

function killGroup(group) {
  try {
    process.kill(-group, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

if (import.meta.main) {
  process.exitCode = await runUnitTests(process.argv.slice(2));
}
