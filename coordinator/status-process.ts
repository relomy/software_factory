import { execFileSync } from "node:child_process";

// Status observes only process existence and start time; never capture arguments or environment.
export function observeStatusProcess(pid: number) {
  try {
    const start = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const time = Date.parse(start);
    return {
      exists: Boolean(start),
      startedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    };
  } catch {
    return { exists: null, startedAt: null };
  }
}
