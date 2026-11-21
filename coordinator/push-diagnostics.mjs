import { spawn, execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  open,
  mkdtemp,
  mkdir,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gitChildEnv } from "./git-env.mjs";

const execFileAsync = promisify(execFile);
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const supervisor = fileURLToPath(
  new URL("./push-hook-supervisor.mjs", import.meta.url)
);
const unknown = "hook-exit=unknown; hook-signal=unknown";
const OUTPUT_LIMIT = 8192;

function redactOutput(value, env) {
  const authorization = env.GIT_CONFIG_VALUE_2?.replace(
    /^Authorization:\s*/iu,
    ""
  );
  const credential = authorization?.startsWith("Basic ")
    ? Buffer.from(authorization.slice(6), "base64")
        .toString("utf8")
        .split(":")
        .slice(1)
        .join(":")
    : undefined;
  let output = value;
  for (const secret of [
    env.FACTORY_WRITER_TOKEN,
    authorization,
    credential,
  ].filter(Boolean))
    output = output.replaceAll(secret, "[REDACTED]");
  output = output
    .replace(/(Authorization:\s*)[^\r\n]+/giu, "$1[REDACTED]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
      "[REDACTED]"
    );
  return Buffer.from(output).subarray(-OUTPUT_LIMIT).toString("utf8");
}

// Only unattended pushes use this adapter. The private pipe contains a bounded
// protocol, never Git trace; ordinary push output is retained only on failure.
export async function runObservedPush({
  args,
  cwd,
  env,
  diagnosticsDirectory,
}) {
  let directory;
  let prePush = `unknown; ${unknown}`;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-path", "hooks"],
      { cwd, env: gitChildEnv(env) }
    );
    const hooks = resolve(cwd, stdout.trim());
    const executable = async (path) => {
      try {
        await access(path, constants.X_OK);
        return (await stat(path)).isFile();
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) return false;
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
    let outputTail = Buffer.alloc(0);
    const result = await new Promise((resolveResult) => {
      const child = spawn("git", args, {
        cwd,
        env: gitChildEnv(childEnv),
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      const retain = (chunk) => {
        outputTail = Buffer.concat([outputTail, chunk]).subarray(-OUTPUT_LIMIT);
      };
      child.stdout.on("data", retain);
      child.stderr.on("data", retain);
      child.stdio[3].on("data", (chunk) => {
        if (oversized) return;
        if (wire.length + chunk.length > 128) {
          oversized = true;
          wire = "";
          return;
        }
        wire += chunk.toString("ascii");
      });
      child.on("error", (error) => resolveResult({ code: error.code }));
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
          wire
        )
      )
        prePush = `completed; hook-exit=unknown; hook-signal=${wire.slice(15).trim()}`;
      else if (oversized || wire !== "") prePush = `unknown; ${unknown}`;
    }
    const failed = result.code !== 0 || result.signal;
    let hookOutputPath;
    if (failed && diagnosticsDirectory && outputTail.length) {
      await mkdir(diagnosticsDirectory, { recursive: true, mode: 0o700 });
      await chmod(diagnosticsDirectory, 0o700);
      hookOutputPath = join(diagnosticsDirectory, "push-hook-output-tail.log");
      const tail = redactOutput(outputTail.toString("utf8"), env);
      const output = await open(
        hookOutputPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_TRUNC |
          constants.O_NOFOLLOW,
        0o600
      );
      try {
        await output.chmod(0o600);
        await output.writeFile(tail);
      } finally {
        await output.close();
      }
    }
    if (failed) {
      const hookFailed =
        /completed; hook-exit=(?:[1-9]\d*|unknown); hook-signal=(?:none|terminated|killed|interrupted|other)/u.test(
          prePush
        );
      const status = /\b(?:HTTP|remote:).*?\b(\d{3})\b/iu.exec(
        outputTail.toString("utf8")
      )?.[1];
      let reason;
      if (hookFailed) reason = "hook failure";
      else if (status) reason = `HTTP status ${status}`;
      else if (
        /(?:authentication failed|invalid username or password|access denied|permission denied)/iu.test(
          outputTail.toString("utf8")
        )
      )
        reason = "credential rejection";
      throw Object.assign(new Error("Git push failed"), {
        code: result.code,
        signal: result.signal,
        prePush,
        hookOutputPath,
        reason,
      });
    }
    return { prePush };
  } catch (error) {
    // Never retain command errors, arguments, paths, output or a raw cause.
    const code =
      Number.isInteger(error.code) && error.code >= 0 && error.code <= 255
        ? error.code
        : ["ENOENT", "EACCES"].includes(error.code)
          ? error.code
          : undefined;
    throw Object.assign(new Error("Git push diagnostics failed"), {
      code,
      prePush,
      hookOutputPath: error.hookOutputPath,
      reason: error.reason,
    });
  } finally {
    if (directory)
      await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
