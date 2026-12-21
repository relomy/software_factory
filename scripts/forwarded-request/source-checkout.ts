// Prepares the forwarded repository's source checkout: a clean `main` with its canonical HTTPS origin, fast-forwarded
// to GitHub's `main` with the writer credential and holding a valid factory config. Private to
// `scripts/forwarded-request.ts`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  FactoryConfigError,
  gitFileReader,
  loadFactoryConfig,
} from "../../coordinator/factory-config.ts";
import { gitChildEnv } from "../../coordinator/git-env.ts";
import { hostGit } from "../../coordinator/host-git.ts";
import {
  gitFailureReason,
  isRetryableReason,
} from "../../coordinator/push-output.ts";
import {
  pauseBetweenAttempts,
  RETRY_DELAYS_MS,
  type Wait,
} from "../../coordinator/retry-delays.ts";

const execFileAsync = promisify(execFile);

// One fetch attempt may run this long. The first fetch of a served repository downloads all of it, so it gets longer.
export const FETCH_TIMEOUT_MS = 60_000;
export const FIRST_FETCH_TIMEOUT_MS = 300_000;

export interface FetchRetryOptions {
  wait?: Wait;
  timeoutMs?: number;
  firstFetchTimeoutMs?: number;
}

export interface PrepareOptions extends FetchRetryOptions {
  // False skips the config check. Only for a refresh of software_factory's own checkout, where the running code
  // predates the fast-forward and would judge the new `.factory.json` with the old validator.
  validateConfig?: boolean;
}

function hasOriginMain(checkout: string) {
  try {
    hostGit(
      checkout,
      "rev-parse",
      "--verify",
      "-q",
      "refs/remotes/origin/main",
    );
    return true;
  } catch {
    return false;
  }
}

// A limit of whole minutes reads as minutes ("5 minutes"), any other as seconds ("0.2s").
export function describeLimit(limitMs: number) {
  const minutes = limitMs / 60_000;
  if (Number.isInteger(minutes) && minutes >= 1)
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `${limitMs / 1000}s`;
}

function fetchFailureText(
  repository: string,
  reason: string | undefined,
  timedOut: boolean,
  limit: number,
  attempt: number,
) {
  const plural = attempt === 1 ? "attempt" : "attempts";
  const cause = timedOut
    ? `the fetch timed out after ${describeLimit(limit)}`
    : (reason ?? "git fetch failed");
  const base = `Could not fetch forwarded source main for ${repository}: ${cause} (${attempt} ${plural})`;
  return reason === "HTTP status 403" || reason === "HTTP status 404"
    ? `${base}; the writer token may lack access to ${repository}`
    : base;
}

// Where a served repository's source checkout lives on the runner: one per repository, derived from the home
// directory and `owner/repo`. The receiver creates it on the first request.
export function standardCheckoutPath(repository: string, home?: string) {
  if (!home || !isAbsolute(home) || /[\r\n]/u.test(home))
    throw new Error("The runner's home directory must be an absolute path");
  return join(home, ".local/share/software-factory/checkouts", repository);
}

// Creates the repository's checkout at `checkout` if nothing is there: an empty `main` whose only remote is the
// canonical origin. No network and no credential; `prepareSourceCheckout` then fills it with the writer's fetch.
// It is built in a sibling directory and renamed into place, so a failure leaves no half-made checkout behind.
export function createMissingCheckout(repository: string, checkout: string) {
  if (existsSync(checkout)) return;
  const parent = dirname(checkout);
  mkdirSync(parent, { recursive: true });
  const building = mkdtempSync(join(parent, `.${basename(checkout)}-`));
  try {
    hostGit(building, "init", "-q", "-b", "main");
    hostGit(
      building,
      "remote",
      "add",
      "origin",
      `https://github.com/${repository}.git`,
    );
    renameSync(building, checkout);
  } catch (error) {
    rmSync(building, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareSourceCheckout(
  repository: string,
  checkout: string,
  access: {
    assertActive: (path: string) => void;
    env: NodeJS.ProcessEnv;
    reject: (reason: string) => Error;
  },
  options: PrepareOptions = {},
) {
  const origin = `https://github.com/${repository}.git`;
  if (
    realpathSync(hostGit(checkout, "rev-parse", "--show-toplevel")) !==
      realpathSync(checkout) ||
    hostGit(checkout, "remote", "get-url", "--all", "origin") !== origin ||
    hostGit(checkout, "remote", "get-url", "--push", "--all", "origin") !==
      origin ||
    hostGit(checkout, "symbolic-ref", "HEAD") !== "refs/heads/main" ||
    hostGit(checkout, "status", "--porcelain")
  )
    throw new Error(
      "Forwarded source must be a clean main checkout with its canonical HTTPS origin",
    );

  const wait = options.wait ?? pauseBetweenAttempts;
  const limit = hasOriginMain(checkout)
    ? (options.timeoutMs ?? FETCH_TIMEOUT_MS)
    : (options.firstFetchTimeoutMs ?? FIRST_FETCH_TIMEOUT_MS);
  for (let attempt = 1; ; attempt += 1) {
    access.assertActive(checkout);
    let reason: string | undefined;
    let timedOut = false;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each retry waits for the attempt before it.
      await execFileAsync(
        "git",
        [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          origin,
          "refs/heads/main:refs/remotes/origin/main",
        ],
        {
          cwd: checkout,
          env: { ...gitChildEnv(), ...access.env },
          timeout: limit,
        },
      );
      break;
    } catch (error) {
      timedOut = (error as { killed?: unknown })?.killed === true;
      reason = timedOut ? undefined : gitFailureReason(error);
    }
    if (reason === "HTTP status 401" || reason === "HTTP credential rejection")
      throw access.reject(reason);
    const delay = RETRY_DELAYS_MS[attempt - 1];
    if (delay === undefined || !(timedOut || isRetryableReason(reason))) {
      // Git's own error can contain the transport credential, so only the fixed reason is kept.
      throw new Error(
        fetchFailureText(repository, reason, timedOut, limit, attempt),
      );
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- The pause before the next attempt.
    await wait(delay);
  }
  hostGit(checkout, "merge", "--ff-only", "refs/remotes/origin/main");
  const commit = hostGit(checkout, "rev-parse", "refs/heads/main");
  if (commit !== hostGit(checkout, "rev-parse", "refs/remotes/origin/main"))
    throw new Error("Forwarded source local main differs from origin/main");
  if (options.validateConfig === false) return;
  // Half of the served-repository gate (ADR 0015): a repository without a valid config is not served.
  try {
    await loadFactoryConfig(
      { commit },
      { readFileAtCommit: gitFileReader({ repositoryPath: checkout }) },
    );
  } catch (error) {
    if (!(error instanceof FactoryConfigError)) throw error;
    // The config error names `.factory.json`, the short commit and the problem.
    throw new Error(`${repository} has no valid ${error.message}`, {
      cause: error,
    });
  }
}
