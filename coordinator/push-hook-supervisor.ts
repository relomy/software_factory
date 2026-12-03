// Host-owned pre-push supervisor. Git invokes the proxy with its original hook
// arguments/stdin/cwd/env; the original executable retains its own path (Husky
// dispatch depends on that path). No telemetry descriptor reaches hook code.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";

const emit = (fact: string) => {
  try {
    writeSync(3, fact);
  } catch {
    /* Observation never changes hook policy. */
  }
};
emit("entered\n");
const child = spawn(process.argv[2]!, process.argv.slice(3), {
  stdio: [0, 1, 2],
});
child.on("error", () => {
  // Could not execute: no completed hook claim, and publication must fail.
  process.exitCode = 1;
});
child.on("close", (code, signal) => {
  if (signal) {
    const category =
      (
        {
          SIGTERM: "terminated",
          SIGKILL: "killed",
          SIGINT: "interrupted",
        } as Partial<Record<NodeJS.Signals, string>>
      )[signal] ?? "other";
    emit(`signal=${category}\n`);
    process.kill(process.pid, signal);
  } else if (Number.isInteger(code) && code! >= 0 && code! <= 255) {
    emit(`exit=${code}\n`);
    process.exitCode = code;
  } else process.exitCode = 1;
});
