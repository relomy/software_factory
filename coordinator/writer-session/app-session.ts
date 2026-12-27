// The GitHub App writer session: validate an unattended request before any GitHub access, mint the one installation
// token of the process and bind it to a guarded `gh` runner and guarded git access. Private to
// `coordinator/writer-session.ts`.
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Gh } from "../cli-dependencies.ts";
import { hostGit, repositorySlug } from "../host-git.ts";
import {
  isLabelCleanupAfterStop,
  UNATTENDED_ACCESS_PREFIX,
  isRefusedAccess,
  refusedConversationLockError,
  type WriterFailureInput,
  missingActivityLabelError,
  safeWriterFailureReason,
  forbiddenDetail,
  toleratedFailure,
  safeApiOperation,
} from "../writer-failure.ts";
import { isIdempotentCall, retryServerErrors } from "./github-retry.ts";
import type { Wait } from "../retry-delays.ts";
import { isSandboxReadable } from "./sandbox-read-roots.ts";
import {
  mintInstallationToken,
  parseAppKey,
  type Fetch,
  type GithubAppSettings,
} from "./github-app.ts";
import type { WriterSession } from "./types.ts";

export const WRITER_FLAG_NAMES = {
  keyFile: "--writer-app-key-file",
  clientId: "--writer-app-client-id",
  slug: "--writer-app-slug",
} as const;

export function secretsOf(token: string) {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return [token, `Basic ${basic}`, `x-access-token:${token}`];
}

function assertGitAuth(repositoryPath: string) {
  // GIT_CONFIG redirects `git config` itself, hiding the transport repository's config.
  if (process.env.GIT_CONFIG)
    throw new Error("Unattended git refuses inherited GIT_CONFIG");
  // A URL path-specific header wins over the injected host-wide Authorization header.
  // Reject every URL-specific header, including included/worktree config, without reading
  // or reporting its value. Repeat for the actual transport repository (legacy runs too).
  const keys = hostGit(repositoryPath, "config", "--name-only", "--list");
  if (keys.split("\n").some((key) => /^http\..+\.extraheader$/iu.test(key)))
    throw new Error("Unattended git refuses URL-specific HTTP headers");
  if (
    keys
      .split("\n")
      .some((key) =>
        /^(?:url\..+\.(?:insteadof|pushinsteadof)|http(?:\..+)?\.cookiefile|http\..+\.followredirects)$/iu.test(
          key,
        ),
      )
  )
    throw new Error(
      "Unattended git refuses URL rewrites, cookies or redirects",
    );
}

const privateOwned = (info: { mode: number; uid: number }) =>
  !(info.mode & 0o077) && (!process.getuid || info.uid === process.getuid());

// Reads the App key file after the location and ownership checks; every refusal precedes any GitHub call.
async function readKeyFile(
  file: string,
  args: string[],
  stateDirectory: string,
) {
  const value = (flag: string) => args[args.indexOf(flag) + 1]!;
  const path = await realpath(file);
  const entry = await lstat(file);
  const parent = await stat(dirname(path));
  if (!entry.isFile() || entry.isSymbolicLink() || !privateOwned(parent))
    throw new Error(
      "Writer App key file and parent must be owner-only and operator-owned; no symlinks",
    );
  if (
    await isSandboxReadable(path, [
      stateDirectory,
      ...["--repo", "--state-dir", "--codex-home"]
        .filter((flag) => args.includes(flag))
        .map(value),
    ])
  )
    throw new Error(
      "Writer App key must be outside repositories, temporary directories and sandbox/evidence storage or sandbox read roots",
    );
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || !privateOwned(info) || !(info.mode & 0o400))
      throw new Error(
        "Writer App key file must be readable, owner-only and operator-owned",
      );
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

const TOLERATED_CALLS = {
  inline: "GitHub inline review call failed",
  "request-event": "GitHub request event read failed, access stays active",
} as const;

// A cancelled call is no answer from GitHub, so it is tolerated only where every failure is: the request event read,
// which has its own time limit.
function toleratedCall(
  error: WriterFailureInput,
  operation: string,
  activityLabel: string | undefined,
  signal: AbortSignal | undefined,
) {
  const kind = toleratedFailure(error, operation, activityLabel);
  return signal?.aborted && kind !== "request-event" ? undefined : kind;
}

export interface AppSessionInput {
  /** The command line as given, with the writer flags. */
  args: string[];
  /** The command line with the writer flags consumed. */
  remaining: string[];
  app: GithubAppSettings | undefined;
  refresh: boolean | undefined;
  forwardedRequest: boolean | undefined;
  gh: Gh;
  fetch: Fetch;
  stateDirectory: string;
  /** The pause before a retry of a GitHub 5xx; a real timer when absent. */
  wait?: Wait | undefined;
}

export async function openAppSession({
  args,
  remaining,
  app,
  refresh,
  forwardedRequest,
  gh,
  fetch,
  stateDirectory,
  wait,
}: AppSessionInput): Promise<WriterSession> {
  if (
    !refresh &&
    !["run", "review", "explore", "update-branch"].includes(args[0]!)
  )
    throw new Error(
      "Writer credential flags apply only to run, review, explore and update-branch",
    );
  if (!app)
    throw new Error(
      "--unattended requires --writer-app-key-file, --writer-app-client-id and --writer-app-slug",
    );
  if (!args.includes("--repo"))
    throw new Error("The GitHub App writer requires --repo");
  for (const flag of [
    "--repo",
    "--state-dir",
    "--codex-home",
    ...Object.values(WRITER_FLAG_NAMES),
  ])
    if (args.filter((arg: string) => arg === flag).length > 1)
      throw new Error(
        `Duplicate ${flag} is not allowed with writer credential flags`,
      );
  const repo = resolve(args[args.indexOf("--repo") + 1]!);
  const key = parseAppKey(await readKeyFile(app.keyFile, args, stateDirectory));
  assertGitAuth(repo);
  const url = hostGit(repo, "remote", "get-url", "origin");
  if (!/^https:\/\/github\.com\/[^@\s]+$/u.test(url.trim()))
    throw new Error(
      "Unattended access requires an HTTPS github.com origin without embedded credentials",
    );
  // Minted once per process: a resumed or retried run is a new process and mints its own token.
  const minted = await mintInstallationToken({
    key,
    settings: app,
    repository: repositorySlug(repo)!,
    fetch,
  });
  const { token } = minted;
  let stopped = false;
  let rejection: { category: string; detail: string } | undefined;
  const controller = new AbortController();
  const assertActive = (repositoryPath?: string) => {
    if (stopped)
      throw new Error(
        `${UNATTENDED_ACCESS_PREFIX} stopped after ${rejection?.category ?? "failure"}${rejection?.detail ? `: ${rejection.detail}` : ""}`,
      );
    if (repositoryPath) {
      try {
        assertGitAuth(repositoryPath);
      } catch (error) {
        stopped = true;
        controller.abort(error);
        throw error;
      }
    }
  };
  const reject = (detail?: unknown) => {
    stopped = true;
    const safeDetail = typeof detail === "string" ? detail : "";
    const message =
      Date.now() >= minted.expiresAt
        ? safeDetail.replace(
            /^(?:HTTP status 401|HTTP credential rejection)(?=; |$)/u,
            "installation token expired",
          )
        : safeDetail;
    // A closed reason leads the detail (`hook failure`, `credential rejection`, `HTTP status <code>`). Later calls name
    // it once, then any remaining detail.
    const [lead, ...rest] = message.split("; ");
    const named =
      /^(?:hook failure|(?:HTTP )?credential rejection|installation token expired|HTTP status \d{3})$/u.test(
        lead!,
      );
    const category = named ? lead! : "GitHub access failure";
    const remainder = named ? rest.join("; ") : message;
    const error = new Error(
      `${UNATTENDED_ACCESS_PREFIX} failed${message ? ` (${message})` : ""}; no further GitHub calls permitted`,
    );
    rejection = { category, detail: remainder };
    controller.abort(error);
    return error;
  };
  const [, header] = secretsOf(token);
  const gitAccess = {
    assertActive,
    reject,
    signal: controller.signal,
    env: {
      LC_ALL: "C", // The closed Git transport reasons are derived from Git's English diagnostics.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/usr/bin/false",
      // Git applies this legacy command-scope string after GIT_CONFIG_COUNT.
      // It must not re-enable helpers or replace our credential/configuration.
      GIT_CONFIG_PARAMETERS: "",
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "http.extraHeader",
      GIT_CONFIG_VALUE_1: "",
      GIT_CONFIG_KEY_2: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_2: `Authorization: ${header}`,
      GIT_CONFIG_KEY_3: "http.followRedirects",
      GIT_CONFIG_VALUE_3: "false",
    },
  };
  const guardedGh =
    (activityTarget?: { repo: string; issue: number }): Gh =>
    async (
      commandArgs,
      { operation: label, activityLabel, ...options } = {},
    ) => {
      const operation = safeApiOperation(commandArgs, label);
      // A stop that left the credential working still lets the run correct its activity labels (#972).
      const cleanup =
        stopped &&
        activityTarget &&
        options.env === undefined &&
        isLabelCleanupAfterStop(
          rejection?.category,
          activityTarget,
          commandArgs,
          options.input,
        );
      if (!cleanup) assertActive();
      try {
        // A GitHub 5xx on an idempotent call is retried before this session decides whether to stop (#972).
        return await retryServerErrors(
          () =>
            gh(commandArgs, {
              ...options,
              env: {
                ...options.env,
                // gh logs each API request and response to stderr (its token redacted). This boundary discards that
                // text; the runner keeps only GitHub's request ID from it, for the failure reason.
                GH_DEBUG: "api",
                GH_TOKEN: token,
                GITHUB_TOKEN: "",
                GH_ENTERPRISE_TOKEN: "",
                GITHUB_ENTERPRISE_TOKEN: "",
              },
            }),
          {
            idempotent: isIdempotentCall(
              commandArgs,
              operation,
              forwardedRequest,
            ),
            signal: options.signal,
            wait,
          },
        );
      } catch (error) {
        // Only allowlisted metadata crosses this boundary: no raw error, output,
        // header, credential or path is retained, even as a cause. A 403 alone
        // also keeps its request line and GitHub's own reason, scrubbed and
        // capped (`forbiddenDetail`).
        const tolerated = toleratedCall(
          error as WriterFailureInput,
          operation,
          activityLabel,
          options.signal,
        );
        if (tolerated === "missing-label") throw missingActivityLabelError();
        if (tolerated === "refused")
          throw refusedConversationLockError(error as WriterFailureInput);
        const reason = safeWriterFailureReason(
          error as WriterFailureInput,
          operation,
        );
        const forbidden = forbiddenDetail(
          error as WriterFailureInput,
          commandArgs,
          secretsOf(token),
        );
        const detail = forbidden ? `${reason}; ${forbidden}` : reason;
        if (tolerated)
          // oxlint-disable-next-line eslint/preserve-caught-error -- Only the safe reason crosses, never the raw error.
          throw new Error(`${TOLERATED_CALLS[tolerated]} (${detail})`);
        // Report this cleanup failure without replacing the reason the session first stopped.
        if (cleanup)
          // oxlint-disable-next-line eslint/preserve-caught-error -- Only the safe reason crosses, never the raw error.
          throw new Error(
            `Unattended GitHub label cleanup failed (${detail}); access stays stopped`,
          );
        // A label call its own caller cancelled says nothing about the credential or GitHub's answer: it fails with the
        // same safe reason, and the session's later calls go ahead. A refusal that arrives as the caller cancels still stops.
        if (
          activityTarget &&
          options.signal?.aborted &&
          !isRefusedAccess(error as WriterFailureInput)
        )
          // oxlint-disable-next-line eslint/preserve-caught-error -- Only the safe reason crosses, never the raw error.
          throw new Error(
            `GitHub activity label call cancelled (${detail}); access stays active`,
          );
        // The rendered issue text only finds images (`issue-images.ts`): its failure costs the images, never the run. A
        // refused credential still stops, as every later call would be refused too.
        if (
          operation === "read issue images" &&
          !isRefusedAccess(error as WriterFailureInput)
        )
          // oxlint-disable-next-line eslint/preserve-caught-error -- Only the safe reason crosses, never the raw error.
          throw new Error(
            `GitHub issue image read failed (${detail}); access stays active`,
          );
        const rejected = reject(detail);
        // The Actions summary takes a 403's detail from this field of the access signal's reason, never from error text.
        if (forbidden)
          Object.assign(rejected, {
            githubRefusal: `gh ${operation}; ${forbidden}`,
            stopCode: "infra-auth",
          });
        throw rejected;
      }
    };
  return {
    args: remaining,
    mode: "github-app",
    identity: () => Promise.resolve(minted.identity),
    gitAccess,
    // The verified scope and bot attribution.
    app: {
      repository: minted.repository,
      slug: minted.slug,
      botId: minted.botId,
    },
    secrets: () => secretsOf(token),
    gh: guardedGh(),
    activityGh: (target) =>
      guardedGh(
        target.repo.toLowerCase() === minted.repository.toLowerCase() &&
          Number.isSafeInteger(target.issue) &&
          target.issue > 0
          ? { ...target }
          : undefined,
      ),
  };
}
