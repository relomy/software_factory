import { spawn } from "node:child_process";
import { constants } from "node:os";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { awaitRelease } from "./prepare-handoff.mjs";

let child;
let interrupted;
let escalation;
function signalGroup(signal) {
  if (!child?.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    console.error(`Cannot signal clone process group: ${error.message}`);
    return true;
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (interrupted) return;
    interrupted = signal;
    signalGroup("SIGTERM");
    escalation = setTimeout(() => signalGroup("SIGKILL"), 1000);
  });
}
const workspace = dirname(process.argv[3]);
if (
  process.env.PREPARE_HANDOFF &&
  !(await awaitRelease(workspace, () => interrupted))
) {
  writeFileSync(join(workspace, ".clone-stopped"), "");
  process.exit(143);
}
child = spawn(
  "git",
  ["clone", "--no-checkout", process.argv[2], process.argv[3]],
  {
    detached: true,
    stdio: "inherit",
  }
);
child.on("error", (error) => console.error(error.message));
const result = await new Promise((resolve) =>
  child.on("close", (code) => resolve(code))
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
