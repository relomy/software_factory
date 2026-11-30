// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { testWithSeatbelt as test } from "./test-capabilities.mjs";
import { inspect } from "node:util";
import { initializeRunRepository } from "./run-repository.mjs";
import { createGitPublisher, publishDraftPullRequest } from "./publication.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// A source checkout whose origin is a disposable bare remote, and an independent run repository cloned from it.
async function fixture(t, { hook, ignore } = {}) {
  const root = await mkdtemp(join(tmpdir(), "factory-publish-independent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const source = join(root, "source");
  createScratchRepo(remote, { bare: true });
  createScratchRepo(source);
  await writeFile(join(source, "f.txt"), "one\n");
  if (hook) {
    await mkdir(join(source, ".githooks"));
    await writeFile(join(source, ".githooks", "pre-push"), hook);
    await chmod(join(source, ".githooks", "pre-push"), 0o755);
    git(source, "config", "core.hooksPath", ".githooks");
  }
  if (ignore) await writeFile(join(source, ".gitignore"), `${ignore}\n`);
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "one");
  git(source, "remote", "add", "origin", remote);
  const startingCommit = git(source, "rev-parse", "HEAD");
  const runRepository = await initializeRunRepository({
    sourcePath: source,
    startingCommit,
    runId: "run-1",
    taskId: "issue-8",
    taskRef: "refs/heads/factory-work",
    directory: join(root, "runtime"),
    git,
    record: async () => {},
  });
  const repo = runRepository.repositoryPath;
  git(repo, "config", "user.email", "factory@example.invalid");
  git(repo, "config", "user.name", "Factory Test");
  const commitInRun = async (text) => {
    await writeFile(join(repo, "f.txt"), text);
    git(repo, "commit", "-q", "-am", text.trim());
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/heads/factory-work", head);
    return head;
  };
  const sourceSnapshot = () => ({
    refs: git(source, "for-each-ref"),
    config: git(source, "config", "--list"),
    status: git(source, "status", "--porcelain"),
    objects: git(source, "count-objects", "-v"),
  });
  return {
    root,
    remote,
    source,
    startingCommit,
    runRepository,
    repo,
    commitInRun,
    sourceSnapshot,
    publisher: createGitPublisher({
      repositoryPath: source,
      diagnosticsDirectory: join(root, "diagnostics"),
    }),
  };
}

const ref = "refs/heads/factory/issue-8";
test("publishes the approved head from independent storage to the resolved remote and leaves the source unchanged", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const before = f.sourceSnapshot();
  assert.equal(
    await f.publisher.remoteBranchSha({
      branch: "factory/issue-8",
      runRepository: f.runRepository,
    }),
    null
  );
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.deepEqual(f.sourceSnapshot(), before);
  assert.throws(() => git(f.source, "cat-file", "-e", `${head}^{commit}`));
  assert.equal(git(f.repo, "remote"), "");
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("the pre-push hook runs against a clean checkout of the approved head, not model task files", async (t) => {
  const f = await fixture(t, {
    hook: '#!/bin/sh\ntest -z "$(git status --porcelain)" && test "$(cat f.txt)" = two\n',
  });
  const head = await f.commitInRun("two\n");
  await writeFile(join(f.repo, "dirty.txt"), "uncommitted model file\n");
  await writeFile(join(f.repo, "f.txt"), "dirty edit\n");
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(await readFile(join(f.repo, "f.txt"), "utf8"), "dirty edit\n");
});
test("the repository's setup runs in the publication checkout before the pre-push hook, without the writer credential", async (t) => {
  const f = await fixture(t, {
    ignore: "deps/\nseen-token",
    hook: '#!/bin/sh\ntest "$(cat deps/installed)" = "$(git rev-parse HEAD)|unset" && /bin/sh -c \'test -z "$FACTORY_WRITER_TOKEN"\'\n',
  });
  const head = await f.commitInRun("two\n");
  const credential = join(f.root, "writer-credential");
  await writeFile(credential, "synthetic secret", { mode: 0o600 });
  process.env.FACTORY_WRITER_TOKEN = "writer-secret";
  t.after(() => {
    delete process.env.FACTORY_WRITER_TOKEN;
  });
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      `! ( : < '${credential}' )`,
      "mkdir deps",
      'printf "%s|%s" "$(git rev-parse HEAD)" "${FACTORY_WRITER_TOKEN-unset}" > deps/installed',
    ],
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("setup sees an allowlisted environment with package lifecycle scripts disabled", async (t) => {
  const f = await fixture(t, {
    ignore: "seen-env",
    hook: '#!/bin/sh\ntest "$(cat seen-env)" = "true|unset|git-on-path"\n',
  });
  const head = await f.commitInRun("two\n");
  process.env.UNRELATED_SECRET = "operator-secret";
  process.env.npm_config_ignore_scripts = "false";
  t.after(() => {
    delete process.env.UNRELATED_SECRET;
    delete process.env.npm_config_ignore_scripts;
  });
  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
    setupCommands: [
      'printf "%s|%s|%s" "${npm_config_ignore_scripts-unset}" "${UNRELATED_SECRET-unset}" "$(command -v git >/dev/null && echo git-on-path)" > seen-env',
    ],
  });
  assert.equal(git(f.remote, "rev-parse", ref), head);
});
test("a failing setup command blocks publication and names the command", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands: ["echo broken >&2; exit 3"],
    }),
    /Setup command failed in the publication validation sandbox \(exit code 3\): echo broken >&2; exit 3/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("a setup failure exposes only its bounded summary, without the raw subprocess cause", async (t) => {
  const f = await fixture(t);
  const canary = "synthetic-setup-output-canary";
  await writeFile(
    join(f.repo, "setup-failure.mjs"),
    `process.stdout.write(${JSON.stringify(canary)} + "x".repeat(5000)); process.exit(3);\n`
  );
  git(f.repo, "add", "setup-failure.mjs");
  const head = await f.commitInRun("two\n");
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands: ["node setup-failure.mjs"],
    }),
    (error) => {
      assert.match(
        error.message,
        /Setup command failed in the publication validation sandbox \(exit code 3\)/
      );
      assert.equal(error.cause, undefined);
      assert.equal(inspect(error, { depth: null }).includes(canary), false);
      return true;
    }
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
});
it("publishDraftPullRequest hands the run's recorded setup commands to the publisher", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const seen = [];
  const publication = {
    git: {
      remoteBranchSha: async () => null,
      publishBranch: async (args) => seen.push(args.setupCommands),
    },
    tracker: {
      findPullRequest: async () => null,
      createDraftPullRequest: async () => ({
        number: 1,
        url: "u",
        draft: true,
      }),
    },
  };
  await assert.rejects(
    publishDraftPullRequest({
      publication,
      task: { id: "issue-8" },
      state: {
        startingCommit: f.startingCommit,
        currentHead: head,
        runRepository: f.runRepository,
        executionConfig: { setupCommands: ["npm run setup"] },
      },
    }),
    /after publishing/u
  );
  assert.deepEqual(seen, [["npm run setup"]]);
});
test("a failing pre-push hook blocks publication and keeps redacted output in a private log", async (t) => {
  const f = await fixture(t, {
    hook: "#!/bin/sh\necho hook-diagnostic >&2\necho Authorization: secret >&2\nexit 1\n",
  });
  const head = await f.commitInRun("two\n");
  const path = join(f.root, "diagnostics", "push-hook-output-tail.log");
  const publish = (setupCommands) =>
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      setupCommands,
    });
  await assert.rejects(
    publish(["chmod -x .githooks/pre-push"]),
    /required pre-push hook is unavailable/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
  await assert.rejects(
    publish([]),
    (error) =>
      error.message.includes(path) &&
      !/hook-diagnostic|secret/u.test(error.message)
  );
  assert.match(
    await readFile(path, "utf8"),
    /hook-diagnostic\nAuthorization: \[REDACTED\]/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
  assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1);
});
test("initial publication force-replaces the remote branch and updates lease against the expected head", async (t) => {
  const f = await fixture(t);
  git(f.source, "push", "-q", "origin", `${f.startingCommit}:${ref}`);
  const first = await f.commitInRun("two\n");
  const call = (commit, extra = {}) =>
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
      ...extra,
    });
  // A branch left by an earlier attempt that is not an ancestor is replaced by the initial force push.
  git(f.source, "commit", "-q", "--allow-empty", "-m", "stray");
  git(f.source, "push", "-q", "--force", "origin", `HEAD:${ref}`);
  await call(first);
  assert.equal(git(f.remote, "rev-parse", ref), first);
  const second = await f.commitInRun("three\n");
  await assert.rejects(call(second, { expectedRemoteSha: f.startingCommit }));
  assert.equal(git(f.remote, "rev-parse", ref), first);
  await call(second, { expectedRemoteSha: first });
  assert.equal(git(f.remote, "rev-parse", ref), second);
});

it("a commit that does not descend from the starting commit is rejected before any push", async (t) => {
  const f = await fixture(t);
  await f.commitInRun("two\n");
  git(f.repo, "checkout", "-q", "--orphan", "unrelated");
  git(f.repo, "commit", "-q", "--allow-empty", "-m", "unrelated");
  const unrelated = git(f.repo, "rev-parse", "HEAD");
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: unrelated,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    /does not descend/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

it("a remote that resolves to the source or run repository is refused", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  git(f.source, "remote", "set-url", "origin", f.source);
  await assert.rejects(
    f.publisher.remoteBranchSha({
      branch: "factory/issue-8",
      runRepository: f.runRepository,
    }),
    /run's own repository/u
  );
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    /run's own repository/u
  );
  assert.throws(() => git(f.source, "rev-parse", ref));
});

test("the push goes to the remote's pushurl, as a plain git push would, not to its fetch url", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const pushTarget = join(f.root, "push-target.git");
  createScratchRepo(pushTarget, { bare: true });
  git(f.source, "config", "remote.origin.pushurl", pushTarget);

  await f.publisher.publishBranch({
    branch: "factory/issue-8",
    commit: head,
    startingCommit: f.startingCommit,
    runRepository: f.runRepository,
  });

  assert.equal(git(pushTarget, "rev-parse", ref), head);
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

it("a pushurl that resolves to the source is refused even when the fetch url is elsewhere", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  git(f.source, "config", "remote.origin.pushurl", f.source);
  await assert.rejects(
    f.publisher.publishBranch({
      branch: "factory/issue-8",
      commit: head,
      startingCommit: f.startingCommit,
      runRepository: f.runRepository,
    }),
    /run's own repository/u
  );
  assert.throws(() => git(f.source, "rev-parse", ref));
  assert.throws(() => git(f.remote, "rev-parse", ref));
});

test("publishDraftPullRequest uses independent storage, rejects an absent branch on update and does not re-push a published head", async (t) => {
  const f = await fixture(t);
  const head = await f.commitInRun("two\n");
  const calls = [];
  const tracker = {
    async findPullRequest() {
      return null;
    },
    async createDraftPullRequest(args) {
      calls.push(args.branch);
      return { number: 7, url: "u", draft: true };
    },
  };
  const state = {
    startingCommit: f.startingCommit,
    currentHead: head,
    prTitle: "t",
    prBody: "b",
    runRepository: f.runRepository,
  };
  const task = { id: "issue-8" };
  const publication = { git: f.publisher, tracker };

  await assert.rejects(
    publishDraftPullRequest({ publication, task, state, update: true }),
    /no remote branch/u
  );
  assert.throws(() => git(f.remote, "rev-parse", ref));

  const published = await publishDraftPullRequest({ publication, task, state });
  assert.equal(git(f.remote, "rev-parse", ref), head);
  assert.equal(published.pullRequest.number, 7);

  // Partial-push retry: the remote already holds the head, so nothing is pushed again and the PR is reused.
  const retried = await publishDraftPullRequest({
    publication,
    task,
    state: {
      ...state,
      publication: { ...published, commit: f.startingCommit },
    },
  });
  assert.equal(retried.commit, head);
  assert.equal(retried.pullRequest.number, 7);
  assert.deepEqual(calls, ["factory/issue-8"]);
});
