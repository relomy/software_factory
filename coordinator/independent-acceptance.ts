import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initializeRunRepository } from "./run-repository.ts";
import type { RunRepositoryGit } from "./run-repository.ts";
import type { createGitPublisher } from "./publication.ts";

type Publisher = ReturnType<typeof createGitPublisher>;
type PublisherOptions = Parameters<typeof createGitPublisher>[0];
type PrePushRun = { exitCode: number; checkout: string };
type PublishFailure = Error & { prePushHook?: PrePushRun };
interface FixtureFile {
  path: string;
  mode: string;
  source: string;
}

// The gate supplies its own pre-push hook, so it proves the publication path honours a target repository's
// pre-push gate without depending on this repository shipping one (#437). The hook is tracked in the approved
// head's tree and the run repository's `core.hooksPath` points at it.
const HOOKS_PATH = "acceptance-hooks";
const FIXTURE_FILES = [
  {
    path: `${HOOKS_PATH}/pre-push`,
    mode: "100755",
    source:
      "#!/bin/sh\n" +
      "read -r local_ref local_sha remote_ref remote_sha || exit 2\n" +
      '[ "$(git rev-parse HEAD)" = "$local_sha" ] || exit 2\n' +
      'exec node --test --test-reporter=tap "acceptance-fixture/*.test.mjs"\n',
  },
  {
    path: "acceptance-fixture/ok.test.mjs",
    mode: "100644",
    source:
      'import test from "node:test";\ntest("acceptance fixture", () => {});\n',
  },
];
const CONTROL_MARKER = "deliberate failure";
const CONTROL_CANARY = "ghp_acceptance_fixture_redaction_canary";
const CONTROL_FILES = [
  {
    path: "acceptance-fixture/control.test.mjs",
    mode: "100644",
    source:
      'import test from "node:test";\n' +
      'test("acceptance control: this candidate must be rejected by the pre-push hook", () => {\n' +
      `  throw new Error("${CONTROL_MARKER} ${CONTROL_CANARY}");\n` +
      "});\n",
  },
];
const IDENTITY = [
  "-c",
  "user.name=Factory Acceptance",
  "-c",
  "user.email=factory-acceptance@example.invalid",
];

// Release acceptance for independent run storage (#143). From a clean, pinned source checkout it creates an
// independent run repository, records an approved head on top of the pinned commit (the pinned tree plus a
// fixture pre-push hook and a passing fixture test), and publishes it to `remote` (a disposable bare repository
// the caller owns) through the real publication path: a clean checkout of the approved head, the repository's
// setup, then the pre-push hook of that tree. It then proves the hook is an enforcing gate by publishing a
// candidate that adds a failing fixture test and requiring that the hook rejects it and the remote never gains
// its branch. Fixture output must stay in a private, redacted diagnostic log.
//
// The publisher reports the result of the hook executed in the sandbox. The hook checks its
// checkout against the ref update on stdin and forwards the exit status of the fixture tests.
//   git(cwd, ...args) -> trimmed stdout, throwing on a non-zero exit
//   createPublisher({ repositoryPath, remote, diagnosticsDirectory, secrets }) -> the publication git effect
export async function runIndependentAcceptance({
  sourcePath,
  directory,
  remote,
  git,
  createPublisher,
  setupCommands = [],
  environment = {},
}: {
  sourcePath: string;
  directory: string;
  remote: string;
  git: RunRepositoryGit;
  createPublisher: (
    options: PublisherOptions,
  ) => Pick<Publisher, "publishBranch" | "remoteBranchSha">;
  setupCommands?: string[];
  environment?: Record<string, string>;
}) {
  sourcePath = realpathSync(sourcePath);
  const sourceState = (): Record<string, string> => ({
    refs: git(sourcePath, "for-each-ref"),
    config: git(sourcePath, "config", "--local", "--list"),
  });
  if (git(sourcePath, "status", "--porcelain", "--untracked-files=all") !== "")
    throw new Error(
      `Source checkout ${sourcePath} is not clean; acceptance runs from a pinned, committed state`,
    );
  const sourceCommit = git(sourcePath, "rev-parse", "HEAD");
  const before = sourceState();
  const runId = `acceptance-${sourceCommit.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
  const branch = `factory/${runId}`;
  const rejectedBranch = `${branch}-rejected`;
  const diagnosticsDirectory = join(directory, runId);
  const hookOutputPath = join(
    diagnosticsDirectory,
    "push-hook-output-tail.log",
  );

  let started = Date.now();
  const runRepository = await initializeRunRepository({
    sourcePath,
    startingCommit: sourceCommit,
    runId,
    taskId: runId,
    taskRef: "refs/heads/factory-acceptance",
    directory,
    git,
    record: async () => {},
  });
  const initializeMs = Date.now() - started;
  const repo = runRepository.repositoryPath;

  git(repo, "config", "core.hooksPath", HOOKS_PATH);
  const approvedCommit = await commitWithFiles(git, repo, sourceCommit, {
    subject: "test(coordinator): record the approved acceptance head (#143)",
    files: FIXTURE_FILES,
  });
  const rejectedCommit = await controlCandidate(git, repo, approvedCommit);

  const publish = async (name: string, commit: string) => {
    const publisher = createPublisher({
      repositoryPath: sourcePath,
      remote,
      diagnosticsDirectory,
      // The harness pushes to a local bare remote with no writer credential, so there is nothing to redact.
      secrets: () => [],
    });
    const call = {
      branch: name === "approved" ? branch : rejectedBranch,
      commit,
      startingCommit: sourceCommit,
      runRepository,
      setupCommands,
    };
    started = Date.now();
    try {
      const result = await publisher.publishBranch(call);
      return { publisher, hook: result.prePushHook, ms: Date.now() - started };
    } catch (error) {
      return {
        publisher,
        error: error as PublishFailure,
        ms: Date.now() - started,
      };
    }
  };

  const approved = await publish("approved", approvedCommit);
  if (approved.error) throw approved.error;
  const hook = approved.hook;
  if (!hook)
    throw new Error(
      "The pre-push hook did not run the fixture tests in the validation checkout",
    );
  if (hook.exitCode !== 0)
    throw new Error(
      `The fixture tests exited with ${hook.exitCode} in ${hook.checkout}`,
    );
  const remoteHead = await approved.publisher.remoteBranchSha({
    branch,
    runRepository,
  });
  if (remoteHead !== approvedCommit)
    throw new Error(
      `Remote branch ${branch} is at ${remoteHead ?? "nothing"} after publishing, expected ${approvedCommit}`,
    );

  const rejected = await publish("rejected", rejectedCommit);
  const rejectedRemote = await rejected.publisher.remoteBranchSha({
    branch: rejectedBranch,
    runRepository,
  });
  if (!rejected.error || rejectedRemote !== null)
    throw new Error(
      `The rejected candidate was published: ${rejectedRemote ?? "the push succeeded"} at ${rejectedBranch}`,
    );
  const rejectedRun = rejected.error.prePushHook;
  if (rejectedRun?.exitCode !== 1)
    throw new Error(
      "The rejected candidate did not report a pre-push hook exit code of 1",
    );
  if (
    rejected.error.message !==
    `Publication pre-push hook exited with code 1. Hook output at ${hookOutputPath}`
  )
    throw new Error(
      "The rejected candidate did not report a sanitized hook error",
    );
  const hookOutput = await readFile(hookOutputPath, "utf8");
  if (
    !hookOutput.includes(`${CONTROL_MARKER} [REDACTED]`) ||
    hookOutput.includes(CONTROL_CANARY) ||
    ((await stat(diagnosticsDirectory)).mode & 0o777) !== 0o700 ||
    ((await stat(hookOutputPath)).mode & 0o777) !== 0o600
  )
    throw new Error(
      "The fixture failure is missing from a private, redacted hook log",
    );
  const remoteHeadAfterRejection = await rejected.publisher.remoteBranchSha({
    branch,
    runRepository,
  });
  if (remoteHeadAfterRejection !== approvedCommit)
    throw new Error(
      "The approved remote branch changed after fixture rejection",
    );

  const after = sourceState();
  for (const key of Object.keys(before))
    if (after[key] !== before[key])
      throw new Error(
        `The source checkout's ${key} changed during acceptance:\n--- before\n${before[key]}\n--- after\n${after[key]}`,
      );

  return {
    sourceCommit,
    approvedCommit,
    branch,
    remote,
    remoteHead,
    hook,
    rejected: {
      branch: rejectedBranch,
      commit: rejectedCommit,
      published: false,
      hookExitCode: rejectedRun.exitCode,
      checkout: rejectedRun.checkout,
      error: rejected.error.message,
    },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      ...environment,
    },
    setupCommands,
    storage: {
      runRepositoryBytes: sizeOf(repo),
      initializeMs,
      publishMs: approved.ms,
      rejectedPublishMs: rejected.ms,
    },
  };
}

// A commit on top of `parent` whose tree is the parent's plus `files`. Plumbing writes it because the run
// repository has no installed dependencies for its commit hooks; the hook that gates publication is pre-push.
// The index is restored to the checked-out starting commit afterwards.
async function commitWithFiles(
  git: RunRepositoryGit,
  repo: string,
  parent: string,
  { subject, files }: { subject: string; files: FixtureFile[] },
) {
  const staged = join(repo, ".git", "acceptance-staged");
  try {
    git(repo, "read-tree", parent);
    for (const { path, mode, source } of files) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One staging file is reused, so blobs are written one at a time.
      await writeFile(staged, source);
      const blob = git(repo, "hash-object", "-w", staged);
      git(
        repo,
        "update-index",
        "--add",
        "--cacheinfo",
        `${mode},${blob},${path}`,
      );
    }
    const tree = git(repo, "write-tree");
    return git(
      repo,
      ...IDENTITY,
      "commit-tree",
      tree,
      "-p",
      parent,
      "-m",
      subject,
    );
  } finally {
    git(repo, "read-tree", "HEAD");
    await rm(staged, { force: true });
  }
}

// A candidate on top of the approved head whose tree adds a test that always fails.
const controlCandidate = (
  git: RunRepositoryGit,
  repo: string,
  parent: string,
) =>
  commitWithFiles(git, repo, parent, {
    subject: "test(coordinator): add a failing acceptance control (#143)",
    files: CONTROL_FILES,
  });

function sizeOf(path: string): number {
  let total = 0;
  for (const name of readdirSync(path)) {
    const entry = join(path, name);
    const entryStat = lstatSync(entry);
    total += entryStat.isDirectory() ? sizeOf(entry) : entryStat.size;
  }
  return total;
}
