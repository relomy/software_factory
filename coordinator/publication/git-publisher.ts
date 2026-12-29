// The publishing operations of the git transport: the intended destination and its own-repository check, the
// retained commit, the remote branch read, the task branch reservation (`reservation-push.ts`), the validated push, and
// the two operations of a run that ended at its deadline: the commits after the published one and their push, unchecked
// (`unchecked-push.ts`).
// Private to `coordinator/publication.ts`, which re-exports `createGitPublisher`; the access guard is `guarded-git.ts`.

import { CLEANED_REFUSAL, isCleanedCheckout } from "../cleaned-checkout.ts";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { hostGit } from "../host-git.ts";
import { privateGitSetup } from "../private-git-setup.ts";
import { validatePublication } from "../publication-validation.ts";
import type { Wait } from "../retry-delays.ts";
import { createGuardedGit, type GitAccess } from "./guarded-git.ts";
import {
  reservationPush,
  type ReservationRequest,
} from "./reservation-push.ts";
import {
  commitsAfter,
  uncheckedPush,
  type UncheckedPush,
} from "./unchecked-push.ts";
import {
  publishScreenshots,
  type ScreenshotFile,
} from "./screenshot-publisher.ts";

function assertPublicationDestination(destination: string) {
  if (!destination.includes("://")) return;
  if (!URL.canParse(destination))
    throw new Error("Publication validation requires a valid destination URL");
  const url = new URL(destination);
  if (url.password || url.search || (url.username && url.protocol !== "ssh:"))
    throw new Error(
      "Publication validation requires a destination URL without embedded credentials or query parameters",
    );
}

/** A path the run's commits touched, with its net line counts from the merge-base to the published head. */
export type ChangedFile = { path: string } & (
  | { added: number; deleted: number }
  | { binary: true }
);

interface GitRunRepository {
  repositoryPath: string;
  sourcePath?: string;
  sourceCommonDirectory?: string;
}

// The refusal for a saved run that has no run repository, so it predates independent publication and must be re-run.
const LEGACY_RUN_REFUSAL =
  "This saved run predates independent publication and has no run repository; re-run the task";

// The paths the commits after `startingCommit` up to `commit` touched, each with its net line counts.
async function changedFilesIn(
  repository: string,
  startingCommit: string,
  commit: string,
) {
  const records = (...args: string[]) =>
    hostGit(repository, ...args)
      .split("\0")
      .filter(Boolean);
  const touched = records(
    "log",
    "--diff-merges=separate",
    "--format=",
    "--name-only",
    "--no-renames",
    "-z",
    `${startingCommit}..${commit}`,
  );
  const net = new Map(
    records(
      "diff",
      "--numstat",
      "--no-renames",
      "-z",
      `${startingCommit}...${commit}`,
    ).map((record) => {
      const [added, deleted, ...rest] = record.split("\t");
      const path = rest.join("\t");
      // Git prints `-` for both counts of a binary file.
      const file: ChangedFile =
        added === "-"
          ? { path, binary: true }
          : { path, added: Number(added), deleted: Number(deleted) };
      return [path, file];
    }),
  );
  // A path whose changes cancel out has no net record; it stays listed.
  return [...new Set(touched)]
    .sort()
    .map(
      (path): ChangedFile => net.get(path) ?? { path, added: 0, deleted: 0 },
    );
}

// Whether `commit` builds on `ancestor` (or is it), rather than replacing it: git exits 1 for "no" and anything else
// is a read that failed.
async function isAncestorIn(
  repository: string,
  ancestor: string,
  commit: string,
) {
  try {
    hostGit(repository, "merge-base", "--is-ancestor", ancestor, commit);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

// Whether a commit after `ancestor` up to `commit` is a merge: it brings in commits that no one on this branch wrote.
async function hasMergeIn(
  repository: string,
  ancestor: string,
  commit: string,
) {
  return (
    hostGit(
      repository,
      "rev-list",
      "--merges",
      "--count",
      `${ancestor}..${commit}`,
    ) !== "0"
  );
}

// A read of the commits after `ancestor` up to `commit`, in the run repository when the request names one.
const onRange =
  <Result>(
    repositoryPath: string,
    read: (
      repository: string,
      ancestor: string,
      commit: string,
    ) => Promise<Result>,
  ) =>
  ({
    ancestor,
    commit,
    runRepository,
  }: {
    ancestor: string;
    commit: string;
    runRepository?: GitRunRepository;
  }) =>
    read(runRepository?.repositoryPath ?? repositoryPath, ancestor, commit);

function isGitRunRepository(value: unknown): value is GitRunRepository {
  return (
    typeof value === "object" &&
    value !== null &&
    "repositoryPath" in value &&
    typeof value.repositoryPath === "string" &&
    value.repositoryPath !== ""
  );
}

// Retains `commit` under a ref of the run repository, so it stays reachable until the publication is recovered.
const retainCommitWith =
  (run: ReturnType<typeof createGuardedGit>) =>
  async ({
    runRepository,
    commit,
  }: {
    runRepository: unknown;
    commit: string;
  }) => {
    if (!isGitRunRepository(runRepository))
      throw new Error("Retaining a commit requires a run repository path");
    const ref = `refs/factory/publication/${commit}`;
    const home = runRepository.repositoryPath;
    const existing = await run(
      ["for-each-ref", "--format=%(objectname)", ref],
      home,
    );
    if (existing.stdout.trim() !== commit)
      await run(["update-ref", ref, commit, ""], home);
    return ref;
  };

// The destination a publication pushes to: the push URL of the remote, checked against the saved repository on a
// recovery and refused when it resolves to one of the run's own repositories.
async function intendedDestination(
  {
    run,
    remote,
    repo,
    repositoryPath,
  }: {
    run: ReturnType<typeof createGuardedGit>;
    remote: string;
    repo: string | undefined;
    repositoryPath: string;
  },
  runRepository: GitRunRepository,
  recovery: boolean,
) {
  // Every push and remote read for a run repository resolves its destination here.
  if (isCleanedCheckout(runRepository.repositoryPath))
    throw new Error(
      `Refusing ${runRepository.repositoryPath}: ${CLEANED_REFUSAL}`,
    );
  // Resolve the actual push URL, including pushurl and pushInsteadOf.
  const configured = (
    await run([
      "remote",
      "get-url",
      "--push",
      ...(recovery ? ["--all"] : []),
      remote,
    ]).catch((error) => {
      if (recovery) throw error;
      return { stdout: remote };
    })
  ).stdout.trim();
  assertPublicationDestination(configured);
  if (recovery && repo) {
    const target =
      /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/iu.exec(
        configured,
      )?.[1];
    if (target?.replace(/\.git$/iu, "").toLowerCase() !== repo.toLowerCase())
      throw new Error(
        "The Git publication destination does not match the saved GitHub repository; inspect origin and its push URL",
      );
  }
  const destination =
    configured.includes("://") ||
    /^[^/]+@[^/]+:/u.test(configured) ||
    isAbsolute(configured)
      ? configured
      : resolve(repositoryPath, configured);
  const own = [
    runRepository.sourcePath,
    runRepository.sourceCommonDirectory,
    runRepository.repositoryPath,
  ].filter(Boolean) as string[];
  const real = await realpath(destination).catch(() => destination);
  const candidates = await Promise.all(own.map((path) => realpath(path)));
  if (candidates.some((path) => real === path || real === join(path, ".git")))
    throw new Error(
      `Publication remote ${remote} resolves to a run's own repository (${destination}); refusing to publish to it`,
    );
  return destination;
}

// Without explicit Git credentials, Git uses ambient authentication.
// Independent publication resolves the destination from read-only source configuration,
// validates in a separate repository, and pushes from the run repository.
export function createGitPublisher({
  repositoryPath,
  remote = "origin",
  repo,
  env = {},
  secrets,
  createSetupPreparer = privateGitSetup,
  access,
  diagnosticsDirectory,
  beforeScreenshotPush,
  wait,
}: {
  repositoryPath: string;
  remote?: string;
  repo?: string;
  env?: Record<string, string | undefined>;
  secrets: () => readonly string[];
  createSetupPreparer?: typeof privateGitSetup;
  access?: GitAccess;
  diagnosticsDirectory?: string;
  // A test seam: runs before each attempt to push the screenshot branch.
  beforeScreenshotPush?: () => void | Promise<void>;
  // A test seam: the wait between `ls-remote` attempts.
  wait?: Wait;
}) {
  const run = createGuardedGit({
    repositoryPath,
    remote,
    env,
    access,
    diagnosticsDirectory,
    secrets,
    ...(wait ? { wait } : {}),
  });
  const intended = (runRepository: GitRunRepository, recovery: boolean) =>
    intendedDestination(
      { run, remote, repo, repositoryPath },
      runRepository,
      recovery,
    );
  return {
    changedFiles: ({
      startingCommit,
      commit,
      runRepository,
    }: {
      startingCommit: string;
      commit: string;
      runRepository?: GitRunRepository;
    }) =>
      changedFilesIn(
        runRepository?.repositoryPath ?? repositoryPath,
        startingCommit,
        commit,
      ),
    unpushedCommits: commitsAfter,
    // The push of commits that passed neither the final checks nor the hook gate (`unchecked-push.ts`).
    pushUnchecked: ({
      runRepository,
      ...request
    }: Omit<UncheckedPush, "run" | "destination"> & {
      runRepository: GitRunRepository;
    }) =>
      uncheckedPush({
        run,
        destination: () => intended(runRepository, false),
        runRepository,
        ...request,
      }),
    isAncestor: onRange(repositoryPath, isAncestorIn),
    hasMerge: onRange(repositoryPath, hasMergeIn),
    retainCommit: retainCommitWith(run),
    async publishScreenshots({
      pullNumber,
      files,
      runId,
      codeCommit,
    }: {
      pullNumber: number | undefined;
      files: ScreenshotFile[];
      runId: string;
      codeCommit: string;
    }) {
      const destination = (
        await run(["remote", "get-url", "--push", remote])
      ).stdout.trim();
      assertPublicationDestination(destination);
      return publishScreenshots({
        run,
        destination,
        repo,
        pullNumber,
        files,
        runId,
        codeCommit,
        beforePush: beforeScreenshotPush,
      });
    },
    async remoteBranchSha({
      branch,
      runRepository,
      recovery = false,
    }: {
      branch: string;
      runRepository?: GitRunRepository;
      recovery?: boolean;
    }) {
      const { stdout } = runRepository
        ? await run(
            [
              "ls-remote",
              await intended(runRepository, recovery),
              `refs/heads/${branch}`,
            ],
            runRepository.repositoryPath,
          )
        : await run(["ls-remote", remote, `refs/heads/${branch}`]);
      return stdout.trim().split(/\s+/u)[0] || null;
    },
    // The task branch reservation (`reservation-push.ts`).
    reserveBranch: ({
      branch,
      startingCommit,
      runRepository,
    }: ReservationRequest<GitRunRepository>) =>
      reservationPush({
        run,
        sourcePath: repositoryPath,
        destination: () => intended(runRepository, false),
        home: runRepository.repositoryPath,
        branch,
        startingCommit,
        guarded: access !== undefined,
      }),
    async publishBranch({
      branch,
      commit,
      startingCommit,
      expectedRemoteSha = undefined,
      requireAbsent = false,
      recovery = false,
      runRepository,
      setupCommands = [],
      diffBase = undefined,
      onPush = undefined,
    }: {
      branch: string;
      commit: string;
      startingCommit?: string;
      expectedRemoteSha?: string | null;
      requireAbsent?: boolean;
      recovery?: boolean;
      runRepository?: GitRunRepository;
      setupCommands?: string[];
      diffBase?: string;
      onPush?: () => Promise<void>;
    }) {
      if (!startingCommit)
        throw new Error(
          "Publication requires the run's recorded starting commit",
        );
      if (!runRepository) throw new Error(LEGACY_RUN_REFUSAL);
      const home = runRepository.repositoryPath;
      try {
        await run(
          ["merge-base", "--is-ancestor", startingCommit, commit],
          home,
        );
      } catch {
        throw new Error(
          `Commit ${commit} does not descend from the recorded starting commit ${startingCommit}`,
        );
      }
      const ref = `refs/heads/${branch}`;
      const destination = await intended(runRepository, recovery);
      const { stdout } = await run(["ls-remote", destination, ref], home);
      const observed = stdout.trim().split(/\s+/u)[0] || null;
      const expected = expectedRemoteSha ?? (requireAbsent ? null : observed);
      if (expected !== observed)
        throw new Error(
          `Publication destination changed for ${ref}; expected ${expected ?? "absence"}, observed ${observed ?? "absence"}`,
        );
      const prePushHook = await validatePublication({
        sourcePath: repositoryPath,
        home,
        commit,
        old: expected,
        ref,
        destination,
        setupCommands,
        diffBase,
        startingCommit,
        diagnosticsDirectory,
        secrets,
        createSetupPreparer,
        rejectHook: access?.reject,
        git: hostGit,
      });
      await onPush?.();
      const result = await run(
        [
          "push",
          "--no-verify",
          "--recurse-submodules=no",
          "--porcelain",
          `--force-with-lease=${ref}:${expected ?? ""}`,
          destination,
          `${commit}:${ref}`,
        ],
        home,
        { transport: "validated-push" },
      );
      if (
        expected !== commit &&
        result.stdout.split("\n").some((line) => line.startsWith("=\t"))
      )
        throw new Error(
          `Publication destination changed for ${ref}; the approved commit arrived during validation`,
        );
      return { branch, commit, ...(prePushHook ? { prePushHook } : {}) };
    },
  };
}
