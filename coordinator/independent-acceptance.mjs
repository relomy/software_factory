import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeRunRepository } from "./run-repository.mjs";

const witnessScript = join(
  dirname(fileURLToPath(import.meta.url)),
  "independent-acceptance-witness.cjs"
);

const CONTROL_PATH = "coordinator/acceptance-control.test.mjs";
const CONTROL_SOURCE =
  'import test from "node:test";\n' +
  'test("acceptance control: this candidate must be rejected by the pre-push hook", () => {\n' +
  '  throw new Error("deliberate failure");\n' +
  "});\n";
const IDENTITY = [
  "-c",
  "user.name=Factory Acceptance",
  "-c",
  "user.email=factory-acceptance@example.invalid",
];

// Release acceptance for independent run storage (#143). From a clean, pinned source checkout it creates an
// independent run repository, records an approved head on top of the pinned commit, and publishes it to
// `remote` (a disposable bare repository the caller owns) through the real publication path: a clean checkout
// of the approved head, the repository's setup, then its own pre-push hook. It then proves the hook is an
// enforcing gate by publishing a candidate that fails the project's tests and requiring that the hook rejects
// it and the remote never gains its branch.
//
// The gate observes the hook rather than trusting it: a preloaded witness records each `node --test` process
// the push starts (where it ran and how it exited), so a hook that did not run the project tests, or ran them
// outside the publication checkout, fails the gate. Nothing is bypassed or stubbed; a failing publication
// throws the publisher's own error. Returns the evidence to record.
//   git(cwd, ...args) -> trimmed stdout, throwing on a non-zero exit
//   createPublisher({ repositoryPath, remote, env }) -> the publication git effect (createGitPublisher)
export async function runIndependentAcceptance({
  sourcePath,
  directory,
  remote,
  git,
  createPublisher,
  setupCommands = [],
  environment = {},
}) {
  sourcePath = realpathSync(sourcePath);
  const sourceState = () => ({
    refs: git(sourcePath, "for-each-ref"),
    config: git(sourcePath, "config", "--local", "--list"),
  });
  if (git(sourcePath, "status", "--porcelain", "--untracked-files=all") !== "")
    throw new Error(
      `Source checkout ${sourcePath} is not clean; acceptance runs from a pinned, committed state`
    );
  const sourceCommit = git(sourcePath, "rev-parse", "HEAD");
  const before = sourceState();
  const runId = `acceptance-${sourceCommit.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
  const branch = `factory/${runId}`;
  const rejectedBranch = `${branch}-rejected`;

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
  const publicationRoot = realpathSync(dirname(repo));

  const approvedCommit = commitOnTop(git, repo, sourceCommit, {
    subject: "test(coordinator): record the approved acceptance head (#143)",
  });
  const rejectedCommit = await controlCandidate(git, repo, approvedCommit);

  const publish = async (name, commit) => {
    const witness = join(publicationRoot, `witness-${name}.jsonl`);
    await rm(witness, { force: true });
    const publisher = createPublisher({
      repositoryPath: sourcePath,
      remote,
      env: {
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${witnessScript}`]
          .filter(Boolean)
          .join(" "),
        FACTORY_ACCEPTANCE_WITNESS: witness,
      },
    });
    const call = {
      branch: name === "approved" ? branch : rejectedBranch,
      commit,
      startingCommit: sourceCommit,
      runRepository,
      setupCommands,
    };
    started = Date.now();
    let error = null;
    try {
      await publisher.publishBranch(call);
    } catch (caught) {
      error = caught;
    }
    return {
      publisher,
      error,
      ms: Date.now() - started,
      testRuns: await testRuns(witness, publicationRoot),
    };
  };

  const approved = await publish("approved", approvedCommit);
  if (approved.error) throw approved.error;
  const hook = approved.testRuns.at(0);
  if (!hook)
    throw new Error(
      `The pre-push hook did not run the project tests in a publication checkout under ${publicationRoot}`
    );
  if (hook.exitCode !== 0)
    throw new Error(
      `The project tests exited with ${hook.exitCode} in ${hook.checkout}`
    );
  const remoteHead = await approved.publisher.remoteBranchSha({
    branch,
    runRepository,
  });
  if (remoteHead !== approvedCommit)
    throw new Error(
      `Remote branch ${branch} is at ${remoteHead ?? "nothing"} after publishing, expected ${approvedCommit}`
    );

  const rejected = await publish("rejected", rejectedCommit);
  const rejectedRemote = await rejected.publisher.remoteBranchSha({
    branch: rejectedBranch,
    runRepository,
  });
  if (!rejected.error || rejectedRemote !== null)
    throw new Error(
      `The rejected candidate was published: ${rejectedRemote ?? "the push succeeded"} at ${rejectedBranch}`
    );
  const rejectedRun = rejected.testRuns.at(0);
  if (!rejectedRun || rejectedRun.exitCode === 0)
    throw new Error(
      `The rejected candidate was not rejected by the project tests: ${rejected.error.message.split("\n")[0]}`
    );

  const after = sourceState();
  for (const key of Object.keys(before))
    if (after[key] !== before[key])
      throw new Error(
        `The source checkout's ${key} changed during acceptance:\n--- before\n${before[key]}\n--- after\n${after[key]}`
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
      error: rejected.error.message.split("\n")[0],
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

// An empty commit: the approved head's tree is the pinned tree, so the project tests the hook runs are the
// pinned project's. Plumbing writes it because the run repository has no installed dependencies for its
// commit hooks; the hook that gates publication is pre-push.
function commitOnTop(git, repo, parent, { subject, tree }) {
  const commit = git(
    repo,
    ...IDENTITY,
    "commit-tree",
    tree ?? `${parent}^{tree}`,
    "-p",
    parent,
    "-m",
    subject
  );
  return commit;
}

// A candidate on top of the approved head whose tree adds a test that always fails.
async function controlCandidate(git, repo, parent) {
  const staged = join(repo, ".git", "acceptance-control.test.mjs");
  await writeFile(staged, CONTROL_SOURCE);
  try {
    const blob = git(repo, "hash-object", "-w", staged);
    git(
      repo,
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${CONTROL_PATH}`
    );
    const tree = git(repo, "write-tree");
    git(repo, "read-tree", parent);
    return commitOnTop(git, repo, parent, {
      subject: "test(coordinator): add a failing acceptance control (#143)",
      tree,
    });
  } finally {
    await rm(staged, { force: true });
  }
}

// The `node --test` processes the push started inside a publication checkout, in start order.
async function testRuns(witness, publicationRoot) {
  const text = await readFile(witness, "utf8").catch(() => "");
  const records = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return records
    .filter(
      (record) =>
        record.event === "start" &&
        record.cwd.startsWith(join(publicationRoot, "publication-"))
    )
    .map((start) => ({
      checkout: start.cwd,
      command: ["node", ...start.execArgv, ...start.argv].join(" "),
      exitCode:
        records.find(
          (record) => record.event === "exit" && record.pid === start.pid
        )?.code ?? null,
    }));
}

function sizeOf(path) {
  let total = 0;
  for (const name of readdirSync(path)) {
    const entry = join(path, name);
    const stat = lstatSync(entry);
    total += stat.isDirectory() ? sizeOf(entry) : stat.size;
  }
  return total;
}
