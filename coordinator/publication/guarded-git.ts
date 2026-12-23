// Running git for publication behind the network access guard: a push or `ls-remote` through an access guard goes to
// the validated URL, and its failure keeps only fixed reasons and process metadata, except that a refusal for a workflow
// file ends nothing and is thrown as `WorkflowPushRefused`. Private to `coordinator/publication.ts` through
// `git-publisher.ts`.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitChildEnv } from "../git-env.ts";
import { WorkflowPushRefused } from "../workflow-files-need-human.ts";
import {
  WORKFLOW_PUSH_REFUSED,
  appendPushRejections,
  gitFailureReason,
  isRetryableReason,
} from "../push-output.ts";
import {
  pauseBetweenAttempts,
  RETRY_DELAYS_MS,
  type Wait,
} from "../retry-delays.ts";
import { runObservedPush } from "../push-diagnostics.ts";

const execFileAsync = promisify(execFile);

export interface GitAccess {
  env?: Record<string, string | undefined>;
  assertActive: (repositoryPath: string) => unknown;
  reject(message?: string): Error;
}

export interface GitResult {
  stdout: string;
}

interface GitFailure {
  code?: unknown;
  reason?: string;
  stderrOutputPath?: string;
}

export function createGuardedGit({
  repositoryPath,
  remote,
  env,
  access,
  diagnosticsDirectory,
  secrets,
  wait = pauseBetweenAttempts,
}: {
  repositoryPath: string;
  remote: string;
  env: Record<string, string | undefined>;
  access: GitAccess | undefined;
  diagnosticsDirectory: string | undefined;
  /** The writer session's secrets, for redacting a failed push's output. */
  secrets: () => readonly string[];
  /** Waits between `ls-remote` attempts; injected so tests do not sleep. */
  wait?: Wait;
}) {
  const run = async (
    args: [string, ...string[]],
    cwd = repositoryPath,
    {
      transport = "ordinary",
    }: { transport?: "ordinary" | "validated-push" } = {},
  ): Promise<GitResult> => {
    const network = ["push", "ls-remote", "fetch"].includes(args[0]);
    if (network) {
      access?.assertActive(cwd);
      if (access) {
        const destinationIndex = args[0] === "push" ? args.length - 2 : 1;
        const destination = args[destinationIndex] as string;
        const url =
          destination === remote
            ? (
                await execFileAsync(
                  "git",
                  ["remote", "get-url", "--push", "--all", remote],
                  { cwd: repositoryPath, env: gitChildEnv() },
                )
              ).stdout.trim()
            : destination;
        if (!/^https:\/\/github\.com\/[^@\s]+$/u.test(url))
          throw access.reject();
        // A named remote can push to multiple URLs. Use the validated URL.
        args = [...args];
        args[destinationIndex] = url;
        // Submodule remotes have not been validated or bound to this credential.
        if (args[0] === "push") args.splice(1, 0, "--recurse-submodules=no");
      }
    }
    const childEnv = gitChildEnv({
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...env,
      ...access?.env,
    });
    // Only `ls-remote` reads alone, so only it is repeated: a push that reported a failure may have reached GitHub.
    const retried = network && access !== undefined && args[0] === "ls-remote";
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (args[0] === "push" && access)
          // oxlint-disable-next-line eslint/no-await-in-loop -- A push is attempted once: the loop only repeats `ls-remote`.
          return await runObservedPush({
            args,
            cwd,
            env: childEnv,
            diagnosticsDirectory,
            secrets: secrets(),
          });
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each retry waits for the attempt before it.
        return await execFileAsync("git", args, { cwd, env: childEnv });
      } catch (error) {
        if (network && access) {
          // Retain only fixed reasons and process metadata from command errors.
          const exit =
            Number.isInteger((error as GitFailure)?.code) &&
            (error as { code: number }).code >= 0 &&
            (error as { code: number }).code <= 255
              ? (error as { code: number }).code
              : "unknown";
          const category =
            {
              __proto__: null,
              ENOENT: "unavailable",
              EACCES: "unavailable",
              ETIMEDOUT: "timeout",
              ABORT_ERR: "aborted",
            }[(error as GitFailure)?.code as string] ??
            (exit !== "unknown" ? "process-exit" : "command-failure");
          const reason =
            args[0] === "push"
              ? (error as GitFailure).reason
              : gitFailureReason(error);
          // GitHub refused the commits' paths, not the credential: the run's GitHub access goes on.
          if (args[0] === "push" && reason === WORKFLOW_PUSH_REFUSED)
            throw new WorkflowPushRefused(
              failureMessage(reason, args[0], category, exit, "", undefined),
            );
          const delay = RETRY_DELAYS_MS[attempt - 1];
          if (
            retried &&
            delay !== undefined &&
            category !== "unavailable" &&
            category !== "aborted" &&
            isRetryableReason(reason)
          ) {
            // A stopped or aborted run makes no further attempt: this throws the access's own stop.
            access.assertActive(cwd);
            try {
              // oxlint-disable-next-line eslint/no-await-in-loop -- The pause before the next attempt.
              await wait(delay);
            } catch {
              throw access.reject(
                failureMessage(reason, args[0], category, exit, "", attempt),
              );
            }
            access.assertActive(cwd);
            continue;
          }
          const stderrDiagnostics = (error as GitFailure).stderrOutputPath
            ? `; push-output=${(error as GitFailure).stderrOutputPath}`
            : "";
          throw access.reject(
            failureMessage(
              reason,
              args[0],
              category,
              exit,
              stderrDiagnostics,
              retried ? attempt : undefined,
            ),
          );
        }
        if (transport === "validated-push")
          appendPushRejections(error as Error & { stdout?: unknown });
        throw error;
      }
    }
  };
  return run;
}

function failureMessage(
  reason: string | undefined,
  operation: string,
  category: string,
  exit: number | string,
  diagnostics: string,
  attempts: number | undefined,
) {
  return `${reason ? `${reason}; ` : ""}git ${operation}; category=${category}; exit=${exit}${attempts === undefined ? "" : `; attempts=${attempts}`}${diagnostics}`;
}
