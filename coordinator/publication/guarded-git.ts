// Running git for publication behind the network access guard: a push or `ls-remote` through an access guard goes to
// the validated URL, and its failure keeps only fixed reasons and process metadata. Private to
// `coordinator/publication.ts` through `git-publisher.ts`.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitChildEnv } from "../git-env.ts";
import { appendPushRejections, gitFailureReason } from "../push-output.ts";
import { runObservedPush } from "../push-diagnostics.ts";

const execFileAsync = promisify(execFile);

export interface GitAccess {
  env?: Record<string, string | undefined>;
  assertActive: (repositoryPath: string) => unknown;
  reject(message?: string): Error;
}

export interface GitResult {
  stdout: string;
  prePush?: string;
}

interface GitFailure {
  code?: unknown;
  reason?: string;
  hookOutputPath?: string;
  stderrOutputPath?: string;
  prePush?: string;
}

export function createGuardedGit({
  repositoryPath,
  remote,
  env,
  access,
  diagnosticsDirectory,
  secrets,
}: {
  repositoryPath: string;
  remote: string;
  env: Record<string, string | undefined>;
  access: GitAccess | undefined;
  diagnosticsDirectory: string | undefined;
  /** The writer session's secrets, for redacting a failed push's output. */
  secrets: () => readonly string[];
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
    try {
      if (args[0] === "push" && access)
        return (await runObservedPush({
          args,
          cwd,
          env: childEnv,
          diagnosticsDirectory,
          secrets: secrets(),
        })) as GitResult;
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
        const diagnostics = (error as GitFailure).hookOutputPath
          ? `; hook-output=${(error as GitFailure).hookOutputPath}`
          : "";
        const stderrDiagnostics = (error as GitFailure).stderrOutputPath
          ? `; push-output=${(error as GitFailure).stderrOutputPath}`
          : "";
        throw access.reject(
          `${reason ? `${reason}; ` : ""}git ${args[0]}; category=${category}; exit=${exit}${(error as GitFailure).prePush ? `; pre-push=${(error as GitFailure).prePush}` : ""}${stderrDiagnostics}${diagnostics}`,
        );
      }
      if (transport === "validated-push")
        appendPushRejections(error as Error & { stdout?: unknown });
      throw error;
    }
  };
  return run;
}
