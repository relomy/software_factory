import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { awaitRelease } from "./prepare-handoff.ts";

let child: ChildProcess | undefined;
let interrupted: NodeJS.Signals | undefined;
let escalation: NodeJS.Timeout | undefined;
function signalGroup(signal: NodeJS.Signals | 0) {
  if (!child?.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    console.error(
      `Cannot signal clone process group: ${(error as Error).message}`,
    );
    return true;
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (interrupted) return;
    interrupted = signal;
    signalGroup("SIGTERM");
    escalation = setTimeout(() => signalGroup("SIGKILL"), 1000);
  });
}
const workspace = dirname(process.argv[3]!);
if (
  process.env.PREPARE_HANDOFF &&
  !(await awaitRelease(workspace, () => interrupted))
) {
  writeFileSync(join(workspace, ".clone-stopped"), "");
  process.exit(143);
}
child = spawn(
  "git",
  ["clone", "--no-checkout", process.argv[2]!, process.argv[3]!],
  {
    detached: true,
    stdio: "inherit",
  },
);
child.on("error", (error) => console.error(error.message));
const result = await new Promise<number | null>((resolve) =>
  child.on("close", (code) => resolve(code)),
);
signalGroup("SIGKILL");
const until = Date.now() + 5000;
while (signalGroup(0)) {
  if (Date.now() >= until) {
    console.error("Clone process group still exists");
    // Do not let the caller remove a workspace with active writers.
    process.exit(125);
  }
  // oxlint-disable-next-line eslint/no-await-in-loop -- Wait for the current clone process to settle before checking again.
  await new Promise((resolve) => setTimeout(resolve, 25));
}
clearTimeout(escalation);
writeFileSync(join(workspace, ".clone-stopped"), "");
process.exitCode = interrupted
  ? 128 + constants.signals[interrupted]
  : (result ?? 1);
