// The review's diff base served beside the head: the target's own server command, run from the base worktree inside
// the review sandbox on another loopback port, so it has the head's server's fixtures-only command and the same
// sandbox limits. Best effort: every failure is a one-line reason, and only an abort rejects.
import { createServer } from "node:net";
import type { BeforeFailure } from "../before-reasons.ts";
import { errorMessageText } from "../error-output.ts";

const READY_MARK = "FACTORY_BASE_SERVER";
const DETAIL_LIMIT = 200;
// The starter's own deadline ends this long before the host's timer, so the host's timer is the last resort.
const HOST_MARGIN_MS = 1500;

// Starts the server detached, with its output in a log file, and waits for the port to answer or the server to exit.
// The server's shell carries the tag (`: <tag>;`, assembled here so the starter's own command line does not hold it
// whole), which is how the host finds its process group to stop it.
const START = `// ${READY_MARK}
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
const [directory, command, port, deadline, tag] = process.argv.slice(1);
const log = (process.env.TMPDIR || "/tmp") + "/factory-base-server-" + process.pid + ".log";
const out = openSync(log, "w");
let exited;
const child = spawn("/bin/sh", ["-c", ": " + tag + "; " + command + " --port " + port + "; exit $?"], {
  cwd: directory, detached: true, stdio: ["ignore", out, out],
});
child.on("exit", (code) => { exited = code; });
child.unref();
closeSync(out);
const tail = () => { try { return readFileSync(log, "utf8").trim().split("\\n").filter(Boolean).slice(-3).join(" | "); } catch { return ""; } };
const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch {} };
const give = (value) => { console.log(JSON.stringify(value)); process.exit(0); };
const end = Date.now() + Number(deadline);
while (Date.now() < end) {
  if (exited !== undefined) give({ ready: false, reason: "server-exited", detail: "exit code " + exited + " " + tail() });
  try {
    await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(1000) });
    give({ ready: true, pid: child.pid });
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 250));
}
stop();
give({ ready: false, reason: "server-timed-out", detail: tail() });
`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const oneLine = (text: string) =>
  text.replaceAll(/\s+/gu, " ").trim().slice(0, DETAIL_LIMIT);

export type BaseServer = { url: string } | BeforeFailure;

interface BaseSandbox {
  exec(
    command: string,
  ): Promise<{ exitCode: number; stdout: string; stderr?: string }>;
}

// A loopback port nothing listens on now. The sandbox shares the host's loopback.
async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Serves `directory` (the base worktree, at the same path in the sandbox) with `serverCommand`. Resolves to its URL, or
 * the fixed reason it is not served with the raw text for the private evidence. `deadlineMs` bounds the wait, and the
 * host's own timer bounds the call too. The server's processes carry `tag`: on an abort or the host's timer, while the
 * server may still be starting, `stop` (from the host) ends them before this returns. Otherwise the caller stops them
 * once the review is over. Only an abort rejects.
 */
export async function serveBase(
  sandbox: BaseSandbox,
  {
    directory,
    serverCommand,
    deadlineMs,
    signal,
    tag,
    stop,
  }: {
    directory: string;
    serverCommand: string;
    deadlineMs: number;
    signal?: AbortSignal;
    tag: string;
    stop: () => Promise<void>;
  },
): Promise<BaseServer> {
  if (deadlineMs <= 0) return { reason: "time-cap" };
  // Best effort here: the caller's own stop is the one that confirms.
  const stopQuietly = () => stop().catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<BaseServer>((resolve, reject) => {
    timer = setTimeout(
      () =>
        void stopQuietly().then(() => resolve({ reason: "server-timed-out" })),
      deadlineMs,
    );
    onAbort = () =>
      void stopQuietly().then(() => reject(signal!.reason as Error));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const start = async (): Promise<BaseServer> => {
    const port = await freePort();
    const starterMs = Math.max(deadlineMs - HOST_MARGIN_MS, 500);
    const result = await sandbox.exec(
      `node --input-type=module -e ${quote(START)} -- ${quote(directory)} ${quote(serverCommand)} ${port} ${starterMs} ${tag}`,
    );
    const line = result.stdout.trim().split("\n").findLast(Boolean) ?? "";
    let parsed: { ready?: boolean; reason?: string; detail?: string };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      return {
        reason: "server-failed",
        detail: oneLine(
          result.stderr || result.stdout || `exit code ${result.exitCode}`,
        ),
      };
    }
    if (!parsed.ready)
      return {
        reason:
          parsed.reason === "server-exited" ||
          parsed.reason === "server-timed-out"
            ? parsed.reason
            : "server-failed",
        detail: oneLine(parsed.detail ?? ""),
      };
    return { url: `http://127.0.0.1:${port}/` };
  };
  const running = start().catch((error: unknown): BaseServer => ({
    reason: "server-failed",
    detail: oneLine(errorMessageText(error)),
  }));
  try {
    const served = await Promise.race([running, interrupted]);
    signal?.throwIfAborted();
    return served;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
