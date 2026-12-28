import { spawn } from "node:child_process";
import { gitChildEnv } from "./git-env.ts";
import {
  createOutputTail,
  failureReason,
  PUSH_OUTPUT_TAIL,
  removeOutputTails,
  writePrivateOutputTail,
} from "./push-output.ts";

// execFile's default maxBuffer, which bounded push stdout before pushes were observed here.
const STDOUT_LIMIT = 1024 * 1024;

// Only unattended pushes use this adapter. The push runs with `--no-verify`, so no hook of the target runs in the
// credentialed process; ordinary push output is retained only on failure, as a redacted tail.
// The retained output tail is redacted against `secrets`, the writer session's list.
interface ObservedPushOptions {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  diagnosticsDirectory?: string;
  secrets?: readonly string[];
  /** Kills the push when it has run this long; it then fails like any push that ended by a signal. */
  timeoutMs?: number;
}

// What the push child's `error` and `close` events resolve to.
interface PushExit {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
}

// The fields of a failure thrown above or by a helper that the catch below reads.
interface PushFailure {
  code?: number | string | null;
  stderrOutputPath?: string;
  reason?: string;
}

export async function runObservedPush({
  args,
  cwd,
  env,
  diagnosticsDirectory,
  secrets = [],
  timeoutMs,
}: ObservedPushOptions) {
  try {
    await removeOutputTails(diagnosticsDirectory);
    const outputTail = createOutputTail();
    const stderrTail = createOutputTail();
    const stdoutTail = createOutputTail();
    // Stdout is returned to the caller only on success (porcelain status lines). On failure only its `!` rejection lines reach the redacted tail file.
    const stdoutChunks: Buffer[] = [];
    let stdoutLength = 0;
    let stdoutOverflow = false;
    const result = await new Promise<PushExit>((resolveResult) => {
      const child = spawn("git", args, {
        cwd,
        env: gitChildEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      });
      child.stdout.on("data", (chunk: Buffer) => {
        outputTail.retain(chunk);
        stdoutTail.retain(chunk);
        if (stdoutOverflow) return;
        stdoutLength += chunk.length;
        if (stdoutLength > STDOUT_LIMIT) {
          // Like execFile's maxBuffer: stop the push and fail it.
          stdoutOverflow = true;
          stdoutChunks.length = 0;
          child.kill();
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        outputTail.retain(chunk);
        stderrTail.retain(chunk);
      });
      child.on("error", (error) =>
        resolveResult({ code: (error as NodeJS.ErrnoException).code }),
      );
      child.on("close", (code, signal) => resolveResult({ code, signal }));
    });
    const failed = result.code !== 0 || result.signal || stdoutOverflow;
    if (failed) {
      // Git's stderr tail is kept for every failed push (#797), redacted before the 8 KiB cap, so a transport,
      // authentication or remote rejection keeps its cause. Under `--porcelain` Git prints the remote's reason on
      // stdout (`!\t<ref>\t[remote rejected] (reason)`), so those lines join the tail before redaction and the cap.
      const rejections = stdoutTail
        .text()
        .split("\n")
        .filter((line) => line.startsWith("!\t"));
      if (rejections.length)
        stderrTail.retain(Buffer.from(`\n${rejections.join("\n")}\n`));
      const stderrOutputPath = await writePrivateOutputTail(
        diagnosticsDirectory,
        PUSH_OUTPUT_TAIL,
        stderrTail.redacted(secrets),
      );
      throw Object.assign(new Error("Git push failed"), {
        code: stdoutOverflow
          ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
          : result.code,
        signal: result.signal,
        stderrOutputPath,
        reason: failureReason(outputTail.text()),
      });
    }
    return { stdout: Buffer.concat(stdoutChunks).toString() };
  } catch (error) {
    // Never retain command errors, arguments, paths, output or a raw cause.
    const code =
      Number.isInteger((error as PushFailure).code) &&
      ((error as PushFailure).code as number) >= 0 &&
      ((error as PushFailure).code as number) <= 255
        ? (error as PushFailure).code
        : ["ENOENT", "EACCES"].includes((error as PushFailure).code as string)
          ? (error as PushFailure).code
          : undefined;
    throw Object.assign(new Error("Git push diagnostics failed"), {
      code,
      stderrOutputPath: (error as PushFailure).stderrOutputPath,
      reason: (error as PushFailure).reason,
    });
  }
}
