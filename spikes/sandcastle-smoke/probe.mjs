import path from "node:path";
import { createSandbox } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

const cwd = path.resolve("workspace");
const sentinelPath = path.resolve("outside-sentinel.txt");
let sandbox;

try {
  sandbox = await createSandbox({
    branch: "spike/no-agent-probe",
    cwd,
    sandbox: seatbelt(),
  });
  const read = await sandbox.exec(`cat ${JSON.stringify(sentinelPath)}`);
  console.log(
    JSON.stringify({
      constructor: "ok",
      probeExitCode: read.exitCode,
      outsideSentinelReadable: read.stdout.trim() === "SMOKE_OUTSIDE_SENTINEL",
      outsideSentinelDenied: read.exitCode !== 0,
    })
  );
} catch (error) {
  console.log(
    JSON.stringify({
      constructor: "failed",
      errorName: error?.name ?? "Error",
      errorMessage: String(error?.message ?? error).slice(0, 240),
    })
  );
  process.exitCode = 1;
} finally {
  if (sandbox) await sandbox.close();
}
