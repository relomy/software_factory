// The gh command runner: one `gh` child process per call, with the caller's environment minus the Langfuse
// settings and with prompts disabled, rejecting with gh's exit code, the HTTP status gh printed and, when the caller
// set `GH_DEBUG=api`, GitHub's request ID from gh's API debug log. Private to `coordinator/gh.ts`.
import { spawn } from "node:child_process";
import { withoutLangfuseEnv } from "../git-env.ts";
import { githubRequestId } from "../github-request-id.ts";

// gh's API debug log on stderr holds one block per response, `< HTTP/...` and then its `< ` headers up to a blank
// line. A paginated call logs every page, so the failed response is the last block.
function lastResponseRequestId(stderr: string) {
  const start = stderr.lastIndexOf("< HTTP/");
  if (start === -1) return undefined;
  const headers = stderr.slice(start).split("\n\n", 1)[0];
  return githubRequestId(
    /^< X-Github-Request-Id: *(\S+)\s*$/imu.exec(headers ?? "")?.[1],
  );
}

// gh prints a failed `gh api` response's JSON body on stdout: GitHub's `message` and `documentation_url`, the reason
// for a refusal. With `--slurp` the body is the last entry of the page array. Only those two strings are read.
function errorBody(stdout: string) {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const body = (Array.isArray(parsed) ? parsed.at(-1) : parsed) as {
      message?: unknown;
      documentation_url?: unknown;
    } | null;
    return {
      ...(typeof body?.message === "string"
        ? { githubMessage: body.message }
        : {}),
      ...(typeof body?.documentation_url === "string"
        ? { documentationUrl: body.documentation_url }
        : {}),
    };
  } catch {
    return {};
  }
}

// A 403 on stderr: the `pr` subcommands print `HTTP 403: <message> (<url>)` and no body, so no status marker ends the
// text; `gh api` prints `gh: <message> (HTTP 403)`.
const STDERR_REFUSAL =
  /^(?:[a-z ]+: )?HTTP 403(?:: (.*?))?(?: \(https:\/\/\S+\))?$|^gh: (.*) \(HTTP 403\)$/gmu;

function stderrRefusal(stderr: string) {
  const match = [...stderr.trim().matchAll(STDERR_REFUSAL)].at(-1);
  if (!match) return undefined;
  const message = match[1] ?? match[2];
  return message ? { githubMessage: message } : {};
}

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
  options?: GhRunOptions,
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
          const finalLine = stderr.trimEnd().split("\n").at(-1) ?? "";
          const parsedStatus =
            /^(?:[a-z ]+: )?HTTP (\d{3})(?:: .*)?$/u.exec(finalLine)?.[1] ??
            /\(HTTP (\d{3})\)$/u.exec(finalLine)?.[1];
          const refusal = stderrRefusal(stderr);
          const status = Number(parsedStatus ?? (refusal ? 403 : undefined));
          const requestId = lastResponseRequestId(stderr);
          const body = { ...refusal, ...errorBody(stdout) };
          reject(
            Object.assign(new Error(message), {
              exitCode: code,
              ...(Number.isInteger(status) && status >= 100 && status <= 599
                ? { status }
                : {}),
              ...(requestId ? { requestId } : {}),
              ...(status === 403 ? body : {}),
            }),
          );
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    });
}
