// The gh command runner: one `gh` child process per call, with the caller's environment minus the Langfuse
// settings and with prompts disabled, rejecting with gh's exit code and the HTTP status gh printed. Private to
// `coordinator/gh.mjs`.
import { spawn } from "node:child_process";
import { withoutLangfuseEnv } from "../git-env.mjs";

/** The command to run (`gh` by default) and the environment every call adds. */
interface GhRunnerSettings {
  command?: string;
  env?: Record<string, string>;
}

/**
 * One call's options: the environment it adds, stdin and an abort signal. The tracker also passes the activity
 * operation and label it reports, for an injected runner to read; this runner ignores them.
 */
export interface GhRunOptions {
  env?: Record<string, string>;
  input?: string;
  signal?: AbortSignal;
  operation?: string;
  activityLabel?: string;
}

/** Runs `gh <args>` and resolves with its stdout. */
export type GhRunner = (
  args: string[],
  options?: GhRunOptions
) => Promise<string>;

export function createGhRunner({
  command = "gh",
  env = {},
}: GhRunnerSettings = {}): GhRunner {
  return (args: string[], options: GhRunOptions = {}) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(command, args, {
        signal: options.signal,
        env: {
          ...withoutLangfuseEnv(process.env),
          GH_PROMPT_DISABLED: "1",
          GIT_TERMINAL_PROMPT: "0",
          ...env,
          ...options.env,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout);
        else {
          const message = `gh ${args[0] ?? ""} failed (exit ${code}): ${stderr.trim()}`;
          const parsedStatus = /\(HTTP (\d{3})\)\s*$/u.exec(message)?.[1];
          const status = Number(parsedStatus);
          reject(
            Object.assign(new Error(message), {
              exitCode: code,
              ...(Number.isInteger(status) && status >= 100 && status <= 599
                ? { status }
                : {}),
            })
          );
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    });
}
