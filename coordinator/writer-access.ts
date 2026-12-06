import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Gh } from "./cli-dependencies.ts";
import { hostGit, repositorySlug } from "./host-git.ts";
import {
  isMissingActivityLabel,
  type WriterFailureInput,
  missingActivityLabelError,
  safeWriterFailureReason,
  safeApiOperation,
} from "./writer-failure.ts";
import { isSandboxReadable } from "./writer-access/sandbox-read-roots.ts";
import {
  APP_NOT_INSTALLED,
  githubAppSettings,
  mintInstallationToken,
  parseAppKey,
  type Fetch,
  type GithubAppFlags,
} from "./writer-access/github-app.ts";

export { isSandboxReadable };
// The onboarding command's read-only installation lookup (`scripts/onboard.ts`) mints through the same code.
export { APP_NOT_INSTALLED, mintInstallationToken, parseAppKey };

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
          key
        )
      )
  )
    throw new Error(
      "Unattended git refuses URL rewrites, cookies or redirects"
    );
}

const WRITER_FLAGS: Record<string, keyof GithubAppFlags> = {
  __proto__: null as never,
  "--writer-app-key-file": "keyFile",
  "--writer-app-client-id": "clientId",
  "--writer-app-slug": "slug",
};

// Consume host authentication flags before command parsing. Neither the key path nor the token belongs in
// runner options, saved execution configuration, or workflow environment variables. Unattended execution writes as
// the GitHub App (whose API requires an injected `fetch`); attended execution takes no writer flags and keeps
// `FACTORY_WRITER_TOKEN` or the operator's `gh` login.
/**
 * `refresh` is the checkout refresh's read-only session (`openRefreshSession`): `args` hold no command, and the
 * permissions are Contents read only. No command line reaches it.
 */
export interface WriterAccessOptions {
  gh: Gh;
  stateDirectory: string;
  preflight?: ((args: string[]) => void) | undefined;
  fetch?: Fetch | undefined;
  forwardedRequest?: boolean | undefined;
  refresh?: boolean | undefined;
}

export async function writerAccess(
  args: string[],
  {
    gh,
    stateDirectory,
    preflight,
    fetch,
    forwardedRequest,
    refresh,
  }: WriterAccessOptions
) {
  let unattended = false;
  const flags: GithubAppFlags = {};
  const remaining: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const name = WRITER_FLAGS[args[i] as string];
    if (args[i] === "--unattended") unattended = true;
    else if (name) {
      flags[name] = args[++i];
      if (!flags[name] || flags[name].startsWith("--"))
        throw new Error(`${args[i - 1]} requires a value`);
    } else remaining.push(args[i]!);
  }
  preflight?.(remaining);
  const app = githubAppSettings(flags, args[0], unattended, {
    forwardedRequest,
    refresh,
  });
  if (app && !fetch)
    throw new Error("The GitHub App writer requires an injected fetch");
  if (!unattended) return { args: remaining };
  if (!refresh && !["run", "review", "explore"].includes(args[0]!))
    throw new Error(
      "Writer credential flags apply only to run, review and explore"
    );
  if (!app)
    throw new Error(
      "--unattended requires --writer-app-key-file, --writer-app-client-id and --writer-app-slug"
    );
  const file = app.keyFile;
  if (!args.includes("--repo"))
    throw new Error("The GitHub App writer requires --repo");
  for (const flag of [
    "--repo",
    "--state-dir",
    "--codex-home",
    ...Object.keys(WRITER_FLAGS),
  ])
    if (args.filter((arg: string) => arg === flag).length > 1)
      throw new Error(
        `Duplicate ${flag} is not allowed with writer credential flags`
      );
  const path = await realpath(file);
  const entry = await lstat(file);
  const parent = await stat(dirname(path));
  const privateOwned = (info: { mode: number; uid: number }) =>
    !(info.mode & 0o077) && (!process.getuid || info.uid === process.getuid());
  if (!entry.isFile() || entry.isSymbolicLink() || !privateOwned(parent))
    throw new Error(
      "Writer App key file and parent must be owner-only and operator-owned; no symlinks"
    );
  const value = (flag: string) => args[args.indexOf(flag) + 1]!;
  if (
    await isSandboxReadable(path, [
      stateDirectory,
      ...["--repo", "--state-dir", "--codex-home"]
        .filter((flag) => args.includes(flag))
        .map(value),
    ])
  )
    throw new Error(
      "Writer App key must be outside repositories, temporary directories and sandbox/evidence storage or sandbox read roots"
    );
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || !privateOwned(info) || !(info.mode & 0o400))
      throw new Error(
        "Writer App key file must be readable, owner-only and operator-owned"
      );
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const key = parseAppKey(text);
  assertGitAuth(resolve(value("--repo")));
  const url = hostGit(resolve(value("--repo")), "remote", "get-url", "origin");
  if (!/^https:\/\/github\.com\/[^@\s]+$/u.test(url.trim()))
    throw new Error(
      "Unattended access requires an HTTPS github.com origin without embedded credentials"
    );
  // Minted once per process: a resumed or retried run is a new process and mints its own token.
  const minted = await mintInstallationToken({
    key,
    settings: app,
    repository: repositorySlug(resolve(value("--repo")))!,
    fetch: fetch!,
  });
  const { token } = minted;
  let stopped = false;
  let rejection: { category: string; detail: string } | undefined;
  const controller = new AbortController();
  const assertActive = (repositoryPath?: string) => {
    if (stopped)
      throw new Error(
        `Unattended GitHub access stopped after ${rejection?.category ?? "failure"}${rejection?.detail ? `: ${rejection.detail}` : ""}`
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
  const reject = (detail: unknown) => {
    stopped = true;
    const safeDetail = typeof detail === "string" ? detail : "";
    const message =
      Date.now() >= minted.expiresAt
        ? safeDetail.replace(
            /^(?:HTTP status 401|HTTP credential rejection)(?=; |$)/u,
            "installation token expired"
          )
        : safeDetail;
    // A closed reason leads the detail (`hook failure`, `credential rejection`, `HTTP status <code>`). Later calls name
    // it once, then any remaining detail.
    const [lead, ...rest] = message.split("; ");
    const named =
      /^(?:hook failure|(?:HTTP )?credential rejection|installation token expired|HTTP status \d{3})$/u.test(
        lead!
      );
    const category = named ? lead! : "GitHub access failure";
    const remainder = named ? rest.join("; ") : message;
    const error = new Error(
      `Unattended GitHub access failed${message ? ` (${message})` : ""}; no further GitHub calls permitted`
    );
    rejection = { category, detail: remainder };
    controller.abort(error);
    return error;
  };
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const access = {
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
      GIT_CONFIG_VALUE_2: `Authorization: Basic ${basic}`,
      GIT_CONFIG_KEY_3: "http.followRedirects",
      GIT_CONFIG_VALUE_3: "false",
    },
  };
  return {
    args: remaining,
    env: { FACTORY_WRITER_TOKEN: token },
    access,
    strictIdentity: true,
    identity: minted.identity,
    // The verified scope and bot attribution.
    app: {
      repository: minted.repository,
      slug: minted.slug,
      botId: minted.botId,
    },
    gh: async (
      commandArgs: string[],
      { operation: label, activityLabel, ...options }: Parameters<Gh>[1] = {}
    ) => {
      assertActive();
      try {
        const result = await gh(commandArgs, {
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
        });
        return result;
      } catch (error) {
        // Only allowlisted metadata crosses this boundary: no raw error, output,
        // endpoint, argument, credential or path is retained, even as a cause.
        const operation = safeApiOperation(commandArgs, label);
        if (
          !options.signal?.aborted &&
          isMissingActivityLabel(
            error as WriterFailureInput,
            operation,
            activityLabel
          )
        )
          throw missingActivityLabelError();
        throw reject(
          safeWriterFailureReason(error as WriterFailureInput, operation)
        );
      }
    },
  };
}
