// Prepares the forwarded repository's source checkout: a clean `main` with its canonical HTTPS origin, fast-forwarded
// to GitHub's `main` with the writer credential and holding a valid factory config. Private to
// `scripts/forwarded-request.ts`.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  gitFileReader,
  loadFactoryConfig,
} from "../../coordinator/factory-config.ts";
import { gitChildEnv } from "../../coordinator/git-env.ts";
import { hostGit } from "../../coordinator/host-git.ts";
import { gitFailureReason } from "../../coordinator/push-output.ts";

export function fetchFailureMessage(repository: string) {
  return `Could not fetch forwarded source main with the factory writer credential; the writer token may lack access to ${repository}`;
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
      `https://github.com/${repository}.git`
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
    reject?: (reason: string) => Error;
  }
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
      "Forwarded source must be a clean main checkout with its canonical HTTPS origin"
    );

  access.assertActive(checkout);
  try {
    execFileSync(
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
        stdio: "pipe",
      }
    );
  } catch (error) {
    const reason = gitFailureReason(error);
    if (
      access.reject &&
      (reason === "HTTP status 401" || reason === "HTTP credential rejection")
    )
      throw access.reject(reason);
    // The underlying error can contain the transport credential.
    // oxlint-disable-next-line eslint/preserve-caught-error -- Do not retain credential-bearing errors.
    throw new Error(fetchFailureMessage(repository));
  }
  hostGit(checkout, "merge", "--ff-only", "refs/remotes/origin/main");
  const commit = hostGit(checkout, "rev-parse", "refs/heads/main");
  if (commit !== hostGit(checkout, "rev-parse", "refs/remotes/origin/main"))
    throw new Error("Forwarded source local main differs from origin/main");
  await loadFactoryConfig(
    { commit },
    { readFileAtCommit: gitFileReader({ repositoryPath: checkout }) }
  );
}
