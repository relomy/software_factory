import { spawn, execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gitChildEnv } from "./git-env.ts";
import {
  createOutputTail,
  failureReason,
  PUSH_OUTPUT_TAIL,
  removeOutputTails,
  writePrivateOutputTail,
  writeHookOutputTail,
} from "./push-output.ts";
import { isMissing } from "./missing-file.ts";

const execFileAsync = promisify(execFile);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const supervisor = fileURLToPath(
  new URL("./push-hook-supervisor.ts", import.meta.url),
);
const unknown = "hook-exit=unknown; hook-signal=unknown";
// execFile's default maxBuffer, which bounded push stdout before pushes were observed here.
const STDOUT_LIMIT = 1024 * 1024;

// Only unattended pushes use this adapter. The private pipe contains a bounded
// protocol, never Git trace; ordinary push output is retained only on failure.
// The retained output tails are redacted against `secrets`, the writer session's list.
interface ObservedPushOptions {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  diagnosticsDirectory?: string;
  secrets?: readonly string[];
}

// What the push child's `error` and `close` events resolve to.
interface PushExit {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
}

// The fields of a failure thrown above or by a helper that the catch below reads.
interface PushFailure {
  code?: number | string | null;
  hookOutputPath?: string;
  stderrOutputPath?: string;
  reason?: string;
}

export async function runObservedPush({
  args,
  cwd,
  env,
  diagnosticsDirectory,
  secrets = [],
}: ObservedPushOptions) {
  let directory: string | undefined;
  let prePush = `unknown; ${unknown}`;
  try {
    await removeOutputTails(diagnosticsDirectory);
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-path", "hooks"],
      { cwd, env: gitChildEnv(env) },
    );
    const hooks = resolve(cwd, stdout.trim());
    const executable = async (path: string) => {
      try {
        await access(path, constants.X_OK);
        return (await stat(path)).isFile();
      } catch (error) {
        if (
          isMissing(error, { notADirectory: true }) ||
          (error as NodeJS.ErrnoException).code === "EACCES"
        )
          return false;
        throw error;
      }
    };
    const present = await executable(join(hooks, "pre-push"));
    prePush = `${present ? "not-entered" : "absent"}; ${unknown}`;
    let childEnv = env;
    if (present) {
      // mkdtemp creates a private directory; exclusive file creation never follows
      // pre-existing links. This stores only executable proxies, no credentials or
      // diagnostic files, and is never added to sandbox mounts or options.
      // Host /tmp is writable by checks sandboxes. Use a private home sibling,
      // outside the run/runtime/cache/Codex grants; do not mount it for any phase.
      directory = await mkdtemp(join(homedir(), ".factory-push-hooks-"));
      for (const name of await readdir(hooks)) {
        const original = join(hooks, name);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect and write one hook proxy at a time.
        if (!(await executable(original))) continue;
        const command =
          name === "pre-push"
            ? `${quote(process.execPath)} ${quote(supervisor)} ${quote(original)} "$@"`
            : `${quote(original)} "$@" 3>&-`;
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect and write one hook proxy at a time.
        await writeFile(join(directory, name), `#!/bin/sh\nexec ${command}\n`, {
          mode: 0o700,
          flag: "wx",
        });
      }
      // Add only hooksPath to the existing command-scope configuration; all auth
      // settings remain selected exactly as before. No repository config is edited.
      const count = Number(env.GIT_CONFIG_COUNT);
      if (!Number.isInteger(count) || count < 0 || count > 100)
        throw new Error("Invalid diagnostic configuration");
      childEnv = {
        ...env,
        GIT_CONFIG_COUNT: String(count + 1),
        [`GIT_CONFIG_KEY_${count}`]: "core.hooksPath",
        [`GIT_CONFIG_VALUE_${count}`]: directory,
      };
    }
    let wire = "";
    let oversized = false;
    const outputTail = createOutputTail();
    const stderrTail = createOutputTail();
    // Stdout is returned to the caller only on success (porcelain status lines); it is never written to a file or a message.
    const stdoutChunks: Buffer[] = [];
    let stdoutLength = 0;
    let stdoutOverflow = false;
    const result = await new Promise<PushExit>((resolveResult) => {
      const child = spawn("git", args, {
        cwd,
        env: gitChildEnv(childEnv),
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      child.stdout!.on("data", (chunk: Buffer) => {
        outputTail.retain(chunk);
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
      child.stderr!.on("data", (chunk: Buffer) => {
        outputTail.retain(chunk);
        stderrTail.retain(chunk);
      });
      child.stdio[3]!.on("data", (chunk: Buffer) => {
        if (oversized) return;
        if (wire.length + chunk.length > 128) {
          oversized = true;
          wire = "";
          return;
        }
        wire += chunk.toString("ascii");
      });
      child.on("error", (error) =>
        resolveResult({ code: (error as NodeJS.ErrnoException).code }),
      );
      child.on("close", (code, signal) => resolveResult({ code, signal }));
    });
    if (present) {
      if (!oversized && wire === "entered\n") prePush = `entered; ${unknown}`;
      else if (
        !oversized &&
        /^entered\nexit=(?:0|[1-9]\d{0,2})\n$/u.test(wire) &&
        Number(wire.slice(13)) <= 255
      )
        prePush = `completed; hook-exit=${Number(wire.slice(13))}; hook-signal=none`;
      else if (
        !oversized &&
        /^entered\nsignal=(?:terminated|killed|interrupted|other)\n$/u.test(
          wire,
        )
      )
        prePush = `completed; hook-exit=unknown; hook-signal=${wire.slice(15).trim()}`;
      else if (oversized || wire !== "") prePush = `unknown; ${unknown}`;
    }
    const failed = result.code !== 0 || result.signal || stdoutOverflow;
    if (failed) {
      const hookFailed =
        /completed; hook-exit=(?:[1-9]\d*|unknown); hook-signal=(?:none|terminated|killed|interrupted|other)/u.test(
          prePush,
        );
      // Two tails, both redacted before the 8 KiB cap. Git's stderr tail is kept for every failed push (#797), so a
      // transport, authentication or remote rejection keeps its cause. The combined stdout and stderr tail is kept
      // as the hook tail only when the pre-push hook failed (#339), because then the hook's own output explains it.
      const hookOutputPath = hookFailed
        ? await writeHookOutputTail(
            diagnosticsDirectory,
            outputTail.redacted(secrets),
          )
        : undefined;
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
        prePush,
        hookOutputPath,
        stderrOutputPath,
        reason: hookFailed ? "hook failure" : failureReason(outputTail.text()),
      });
    }
    return { prePush, stdout: Buffer.concat(stdoutChunks).toString() };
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
      prePush,
      hookOutputPath: (error as PushFailure).hookOutputPath,
      stderrOutputPath: (error as PushFailure).stderrOutputPath,
      reason: (error as PushFailure).reason,
    });
  } finally {
    if (directory)
      await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
