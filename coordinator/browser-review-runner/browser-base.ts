// The review's diff base served beside the head: the target's own server command, run from the base worktree inside
// the review sandbox on another loopback port, so it has the head's server's fixtures-only command and the same
// sandbox limits. Best effort: every failure is a one-line reason, and only an abort rejects.
import { createServer } from "node:net";
import { errorMessageText } from "../error-output.ts";

const READY_MARK = "FACTORY_BASE_SERVER";
const REASON_LIMIT = 200;

// Starts the server detached, with its output in a log file, and waits for the port to answer or the server to exit.
const START = `// ${READY_MARK}
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
const [directory, command, port, deadline] = process.argv.slice(1);
const log = (process.env.TMPDIR || "/tmp") + "/factory-base-server-" + process.pid + ".log";
const out = openSync(log, "w");
let exited;
const child = spawn("/bin/sh", ["-c", command + " --port " + port], {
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
  if (exited !== undefined) give({ ready: false, reason: "the server exited with code " + exited, tail: tail() });
  try {
    await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(1000) });
    give({ ready: true, pid: child.pid });
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 250));
}
stop();
give({ ready: false, reason: "the server did not answer within " + Math.round(Number(deadline) / 1000) + " s", tail: tail() });
`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const oneLine = (text: string) =>
  text.replaceAll(/\s+/gu, " ").trim().slice(0, REASON_LIMIT);

export type BaseServer =
  | { url: string; stop: () => Promise<void> }
  | { reason: string };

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
 * Serves `directory` (the base worktree, at the same path in the sandbox) with `serverCommand`. Resolves to its URL and
 * a `stop`, or the reason it is not served. `deadlineMs` bounds the wait; the host's own timer bounds the call too.
 */
export async function serveBase(
  sandbox: BaseSandbox,
  {
    directory,
    serverCommand,
    deadlineMs,
    signal,
  }: {
    directory: string;
    serverCommand: string;
    deadlineMs: number;
    signal?: AbortSignal;
  },
): Promise<BaseServer> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<BaseServer>((resolve, reject) => {
    timer = setTimeout(
      () =>
        resolve({
          reason: `the server did not start within ${Math.round(deadlineMs / 1000)} s`,
        }),
      deadlineMs + 5000,
    );
    onAbort = () => reject(signal!.reason as Error);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const start = async (): Promise<BaseServer> => {
    const port = await freePort();
    const result = await sandbox.exec(
      `node --input-type=module -e ${quote(START)} -- ${quote(directory)} ${quote(serverCommand)} ${port} ${deadlineMs}`,
    );
    const line = result.stdout.trim().split("\n").findLast(Boolean) ?? "";
    let parsed: {
      ready?: boolean;
      pid?: number;
      reason?: string;
      tail?: string;
    };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      return {
        reason: oneLine(
          `the server could not be started: ${result.stderr || result.stdout || `exit code ${result.exitCode}`}`,
        ),
      };
    }
    if (!parsed.ready || typeof parsed.pid !== "number")
      return {
        reason: oneLine(
          `${parsed.reason ?? "the server did not start"}${parsed.tail ? ` (${parsed.tail})` : ""}`,
        ),
      };
    const pid = parsed.pid;
    return {
      url: `http://127.0.0.1:${port}/`,
      // Best effort: closing the sandbox kills what is left.
      stop: async () => {
        await sandbox
          .exec(`kill -- -${pid} 2>/dev/null || true`)
          .catch(() => {});
      },
    };
  };
  const running = start().catch((error: unknown): BaseServer => ({
    reason: oneLine(
      `the server could not be started: ${errorMessageText(error)}`,
    ),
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
