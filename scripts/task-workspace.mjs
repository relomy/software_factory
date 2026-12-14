import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { awaitRelease } from "./prepare-handoff.ts";

export async function runWorkspace(
  command,
  args,
  { deadlineMs = 600000, workspace } = {},
) {
  if (
    !command ||
    !process.env.RUNNER_TEMP ||
    !isAbsolute(process.env.RUNNER_TEMP)
  ) {
    console.error("RUNNER_TEMP must be absolute and a command is required");
    return 2;
  }
  let child;
  let interrupted;
  let escalation;
  const signalGroup = (signal) => {
    if (!child?.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code === "ESRCH") return false;
      console.error(`Cannot signal task process group: ${error.message}`);
      return true;
    }
  };
  const interrupt = (signal) => {
    if (interrupted) return;
    interrupted = signal;
    console.error(
      `Task interruption ${signal}; terminating process group ${child?.pid}`,
    );
    signalGroup("SIGTERM");
    escalation = setTimeout(() => signalGroup("SIGKILL"), 1000);
  };
  const onInt = () => interrupt("SIGINT");
  const onTerm = () => interrupt("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  let temporary;
  let deadline;
  try {
    temporary =
      workspace ?? mkdtempSync(join(process.env.RUNNER_TEMP, "product-ci-"));
    if (workspace) writeFileSync(join(temporary, ".supervisor-owned"), "");
    if (
      process.env.PREPARE_HANDOFF &&
      !(await awaitRelease(temporary, () => interrupted))
    )
      return 143;
    if (interrupted) return 128 + constants.signals[interrupted];
    const probe = process.env.CREDENTIAL_PROBE === "true";
    const productEnv = { ...process.env };
    delete productEnv.PREPARE_HANDOFF;
    delete productEnv.TASK_RECORD;
    delete productEnv.CREDENTIAL_PROBE;
    child = spawn(
      probe ? process.execPath : command,
      probe
        ? [
            join(process.env.GITHUB_WORKSPACE, "scripts/credential-probe.mjs"),
            command,
            ...args,
          ]
        : args,
      {
        detached: true,
        stdio: "inherit",
        cwd: temporary,
        env: {
          ...productEnv,
          TMPDIR: temporary,
          TMP: temporary,
          TEMP: temporary,
        },
      },
    );
    console.error(`Task workspace ${temporary}; process group ${child.pid}`);
    let recordFailed = false;
    if (process.env.TASK_RECORD) {
      try {
        writeFileSync(
          process.env.TASK_RECORD,
          JSON.stringify({
            workspace: temporary,
            group: child.pid,
            run:
              process.env.GITHUB_RUN_ID + "." + process.env.GITHUB_RUN_ATTEMPT,
          }),
          { flag: "wx" },
        );
      } catch (error) {
        console.error(`Cannot record task identity: ${error.message}`);
        recordFailed = true;
        interrupt("SIGTERM");
      }
    }
    deadline = setTimeout(() => interrupt("SIGTERM"), deadlineMs);
    const result = await new Promise((resolve) => {
      child.on("error", (error) => console.error(error.message));
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(deadline);
    signalGroup("SIGKILL");
    // A signal is asynchronous. Retain the directory if the group cannot be
    // observed to exit, rather than racing its remaining writers.
    const until = Date.now() + 5000;
    while (signalGroup(0)) {
      if (Date.now() >= until) {
        console.error(
          `Process group still exists; retained workspace ${temporary}`,
        );
        temporary = undefined;
        return 1;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Poll the existing process group until it exits or reaches the deadline.
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    console.error(
      `Process group ${child.pid} exited; task code ${result.code}, signal ${result.signal}`,
    );
    return recordFailed
      ? 1
      : interrupted
        ? 128 + constants.signals[interrupted]
        : result.signal
          ? 128 + constants.signals[result.signal]
          : (result.code ?? 1);
  } catch (error) {
    if (temporary && child?.pid) {
      console.error(
        `Cannot verify process group; retained workspace ${temporary}`,
      );
      temporary = undefined;
    }
    throw error;
  } finally {
    clearTimeout(deadline);
    clearTimeout(escalation);
    if (temporary) {
      rmSync(temporary, { recursive: true, force: true });
      console.error(`Removed task workspace ${temporary}`);
    }
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const prepared = process.argv[2] === "--workspace";
  process.exitCode = await runWorkspace(
    process.argv[prepared ? 4 : 2],
    process.argv.slice(prepared ? 5 : 3),
    { workspace: prepared ? process.argv[3] : undefined },
  );
}
