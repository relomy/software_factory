// A process with one open Sandcastle sandbox (its real signal handlers) and, when `HOLD_EXIT=1`, a coordinator claim on
// the exit, for `sandcastle-shutdown.test.ts`. Not a test.
import { writeFileSync } from "node:fs";
import { claimProcessExit } from "./run-abort.ts";
import { registerRealSandcastleShutdown } from "./sandcastle-shutdown-fixture.ts";

const marker = process.env.TEARDOWN_MARKER;
if (marker === undefined) throw new Error("TEARDOWN_MARKER is not set");
if (process.env.HOLD_EXIT === "1") claimProcessExit();
await registerRealSandcastleShutdown(() => writeFileSync(marker, ""));
// Registered after Sandcastle's handlers, so it runs only if they did not end the process: a later turn of the event loop
// leaves `.survived`, which the exit that follows a dropped patch cannot.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () =>
    setImmediate(() => writeFileSync(`${marker}.survived`, "")),
  );
writeFileSync(`${marker}.ready`, "");
// With the claim held the process stays until the coordinator would finish; the test ends it.
setInterval(() => {}, 1000);
