// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import {
  closingReference,
  completeReview,
  createGitPublisher,
  createProductionPublication,
  checksFailedMarker,
  notifyFinalChecksFailed,
  postUnparsedReview,
  publishDraftPullRequest,
  reviewMarker,
  runMarker,
  unparsedReviewMarker,
} from "./publication.mjs";
import { findByMarker, neutralizeMarkers } from "./markers.mjs";
import { reportMarker } from "./report.mjs";

const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function environment(body) {
  const root = await mkdtemp(join(tmpdir(), "factory-publication-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "init", "-q", "-b", "main", work);
    git(work, "config", "user.email", "factory@example.invalid");
    git(work, "config", "user.name", "Factory Test");
    await writeFile(join(work, "f.txt"), "one\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "one");
    git(work, "remote", "add", "origin", remote);
    await body({ root, remote, work, stateDirectory: join(root, "state") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function commitChange(work, text) {
  await writeFile(join(work, "f.txt"), text);
  git(work, "commit", "-q", "-am", text.trim());
  return git(work, "rev-parse", "HEAD");
}

function fakeTracker(calls, existing = null) {
  return {
    async findPullRequest(args) {
      calls.push(["find", args]);
      return existing;
    },
    async createDraftPullRequest(args) {
      calls.push(["create", args]);
      return { number: 7, url: "https://example.invalid/pull/7", draft: true };
    },
    async postReviewComment(args) {
      calls.push(["comment", args]);
      return { id: 1 };
    },
    async markReady({ pullRequest }) {
      return { ...pullRequest, draft: false };
    },
  };
}

function runner(order, head) {
  return {
    async run(phase, context) {
      order.push(phase);
      if (phase === "implementation")
        return { result: "implemented", head, prTitle: "feat: do it", prBody };
      if (phase === "checks") return { result: "passed" };
      return { result: "reviewed", head: context.currentHead };
    },
  };
}

const task = {
  id: "issue-8",
  title: "Do it",
  request: "r",
  input: {},
};
const prBody =
  "## Summary\nA\n## Evidence\nBefore and after\n## Merge Danger\nDoor and blast radius";

test("passing checks publish the branch from main and open one draft PR before review", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const order = [];
    const trackerCalls = [];
    const publication = {
      git: createGitPublisher({ repositoryPath: work }),
      tracker: fakeTracker(trackerCalls),
    };
    const wrapped = runner(order, head);
    const original = publication.tracker.createDraftPullRequest;
    publication.tracker.createDraftPullRequest = async (args) => {
      order.push("create-pr");
      return original(args);
    };

    const state = await runTask(task, wrapped, stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: work },
      publication,
    });

    assert.deepEqual(order, [
      "implementation",
      "checks",
      "create-pr",
      "review",
    ]);
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), head);
    assert.equal(state.startingCommit, main);
    assert.equal(state.publication.branch, "factory/issue-8");
    assert.equal(state.publication.commit, head);
    assert.equal(state.publication.pullRequest.number, 7);
    const create = trackerCalls.find(([kind]) => kind === "create")[1];
    assert.equal(create.base, "main");
    assert.ok(create.body.startsWith(prBody));
    assert.match(
      create.body,
      /<!-- software-factory-run:issue-8 -->\n(?:Closes #8\n)?Starting commit: [a-f0-9]{40}\nHead: [a-f0-9]{40}\n$/u
    );
    assert.doesNotMatch(create.body, /Draft pull request for run/u);
    assert.match(create.body, /<!-- software-factory-run:issue-8 -->/);
    assert.equal(
      (
        await JSON.parse(
          await readFile(join(stateDirectory, "issue-8.json"), "utf8")
        )
      ).publication.commit,
      head
    );
  }));

test("invalid implementation PR text blocks before creating a draft", () =>
  environment(async ({ work, stateDirectory }) => {
    const head = await commitChange(work, "two\n");
    for (const [invalidIndex, invalid] of [
      { prTitle: "", prBody },
      { prTitle: "feat: title", prBody: "## Summary\nmissing sections" },
      { prTitle: "feat: title", prBody: undefined },
      { prTitle: undefined, prBody },
      { prTitle: 7, prBody },
      { prTitle: "feat: title", prBody: 7 },
      { prTitle: "feat: title\nCloses #123", prBody },
      { prTitle: "feat: title", prBody: `${prBody}\nCloses #123` },
      {
        prTitle: "feat: title",
        prBody: `${prBody}\n<!-- software-factory-run:spoof -->`,
      },
    ].entries()) {
      const calls = [];
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const state = await runTask(
        { ...task, id: `${task.id}-${invalidIndex}` },
        {
          async run(phase) {
            if (phase === "implementation")
              return { result: "implemented", head, ...invalid };
            if (phase === "checks") return { result: "passed" };
            return { result: "reviewed", head };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          startFromMain: { repositoryPath: work },
          publication: {
            git: createGitPublisher({ repositoryPath: work }),
            tracker: fakeTracker(calls),
          },
        }
      );
      assert.equal(state.status, "needs-human");
      assert.match(
        state.blocker ?? state.questions?.[0] ?? "",
        /prTitle|prBody/u
      );
      assert.equal(
        calls.some(([kind]) => kind === "create"),
        false
      );
    }
  }));

test("no-writers implementation does not require PR text", () =>
  environment(async ({ work, stateDirectory }) => {
    git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const state = await runTask(
      task,
      {
        async run(phase, context) {
          if (phase === "implementation")
            return { result: "implemented", head };
          if (phase === "checks") return { result: "passed" };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      stateDirectory,
      { coordinatorIdentity, startFromMain: { repositoryPath: work } }
    );
    assert.equal(state.status, "human-review");
    assert.equal(state.currentHead, head);
    assert.equal(state.prTitle, undefined);
  }));

test("the created draft PR body closes the source issue when the publication names one", () =>
  environment(async ({ work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const calls = [];
    const publication = {
      git: createGitPublisher({ repositoryPath: work }),
      tracker: fakeTracker(calls),
      closes: "#8",
    };
    await publishDraftPullRequest({
      publication,
      ...reviewable(head, { startingCommit: main }),
    });
    const create = calls.find(([kind]) => kind === "create")[1];
    assert.match(create.body, /^## Summary/mu);
    assert.match(create.body, /\nCloses #8\n/mu);
    assert.match(create.body, /<!-- software-factory-run:issue-8 -->/);
  }));

test("failed checks publish nothing", () =>
  environment(async ({ remote, work, stateDirectory }) => {
    const head = await commitChange(work, "two\n");
    const trackerCalls = [];
    let fixes = 0;
    const failing = {
      async run(phase, context) {
        if (context.baseline) return { result: "passed" };
        if (phase === "implementation")
          return {
            result: "implemented",
            head,
            prTitle: "feat: do it",
            prBody,
          };
        if (phase === "correction")
          return {
            result: "implemented",
            head: await commitChange(work, `fix${++fixes}\n`),
          };
        return { result: "failed", findings: ["bad"] };
      },
    };
    const state = await runTask(task, failing, stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: work },
      publication: {
        git: createGitPublisher({ repositoryPath: work }),
        tracker: fakeTracker(trackerCalls),
      },
    });
    assert.equal(state.status, "checks-failed");
    assert.deepEqual(trackerCalls, []);
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));

test("an existing PR for the run is reused, not duplicated", () =>
  environment(async ({ work, stateDirectory }) => {
    const head = await commitChange(work, "two\n");
    const trackerCalls = [];
    const existing = {
      number: 3,
      url: "https://example.invalid/pull/3",
      draft: true,
    };
    const state = await runTask(task, runner([], head), stateDirectory, {
      coordinatorIdentity,
      startFromMain: { repositoryPath: work },
      publication: {
        git: createGitPublisher({ repositoryPath: work }),
        tracker: fakeTracker(trackerCalls, existing),
      },
    });
    assert.equal(state.publication.pullRequest.number, 3);
    assert.equal(
      trackerCalls.some(([kind]) => kind === "create"),
      false
    );
  }));

test("initial publication force-replaces a stale remote branch; later updates use an expected-SHA lease", () =>
  environment(async ({ remote, work }) => {
    const publisher = createGitPublisher({ repositoryPath: work });
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "stale");
    const stale = await commitChange(work, "stale\n");
    git(work, "push", "-q", "origin", "stale:refs/heads/factory/x");
    git(work, "checkout", "-q", "main");
    git(work, "checkout", "-q", "-b", "fresh", main);
    const fresh = await commitChange(work, "fresh\n");

    await publisher.publishBranch({
      branch: "factory/x",
      commit: fresh,
      startingCommit: main,
    });
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), fresh);
    assert.notEqual(fresh, stale);

    const next = await commitChange(work, "next\n");
    await assert.rejects(
      publisher.publishBranch({
        branch: "factory/x",
        commit: next,
        startingCommit: main,
        expectedRemoteSha: stale,
      })
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), fresh);
    await publisher.publishBranch({
      branch: "factory/x",
      commit: next,
      startingCommit: main,
      expectedRemoteSha: fresh,
    });
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/x"), next);
  }));

test("publication refuses a commit that does not descend from the recorded main commit", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "--orphan", "other");
    await commitChange(work, "orphan\n");
    const orphan = git(work, "rev-parse", "HEAD");
    await assert.rejects(
      createGitPublisher({ repositoryPath: work }).publishBranch({
        branch: "factory/y",
        commit: orphan,
        startingCommit: main,
      }),
      /does not descend/
    );
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));

const reviewable = (commit, extra = {}) => ({
  task,
  state: {
    currentHead: commit,
    startingCommit: extra.startingCommit,
    prTitle: "feat: do it",
    prBody,
    ...extra.state,
  },
});

test("publication without a recorded starting commit is refused", () =>
  environment(async ({ remote, work }) => {
    const head = await commitChange(work, "two\n");
    await assert.rejects(
      publishDraftPullRequest({
        publication: {
          git: createGitPublisher({ repositoryPath: work }),
          tracker: fakeTracker([]),
        },
        ...reviewable(head),
      }),
      /starting commit/
    );
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));

test("a retry after a failed PR create still leaves the remote branch at the commit", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const publication = {
      git: createGitPublisher({ repositoryPath: work }),
      tracker: fakeTracker([]),
    };
    publication.tracker.createDraftPullRequest = async () => {
      throw new Error("gh down");
    };
    await assert.rejects(
      publishDraftPullRequest({
        publication,
        ...reviewable(head, { startingCommit: main }),
      }),
      /gh down/
    );
    // Someone moves the remote branch before the retry.
    git(
      work,
      "push",
      "-q",
      "--force",
      "origin",
      `${main}:refs/heads/factory/issue-8`
    );
    publication.tracker = fakeTracker([]);
    await assert.rejects(
      publishDraftPullRequest({
        publication,
        recovery: true,
        ...reviewable(head, { startingCommit: main }),
      }),
      /points to a different commit/
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), main);
    const published = await publishDraftPullRequest({
      publication,
      ...reviewable(head, { startingCommit: main }),
    });
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), head);
    assert.equal(published.pullRequest.number, 7);
  }));

test("retention survives removing the task branch, and recovery cannot race an independent branch creation", () =>
  environment(async ({ remote, work }) => {
    const publisher = createGitPublisher({ repositoryPath: work });
    const startingCommit = git(work, "rev-parse", "main");
    git(work, "checkout", "-q", "-b", "task");
    const commit = await commitChange(work, "retained\n");
    const runRepository = { repositoryPath: work };
    const ref = await publisher.retainCommit({ runRepository, commit });
    assert.equal(await publisher.retainCommit({ runRepository, commit }), ref);
    git(work, "checkout", "-q", "main");
    git(work, "branch", "-D", "task");
    assert.equal(git(work, "rev-parse", ref), commit);

    git(work, "push", "-q", "origin", "main:refs/heads/factory/issue-8");
    await assert.rejects(
      publisher.publishBranch({
        branch: "factory/issue-8",
        commit,
        startingCommit,
        requireAbsent: true,
      })
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-8"),
      startingCommit
    );
  }));

test("a recorded publication is not trusted when the remote branch no longer holds its commit", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const publication = {
      git: createGitPublisher({ repositoryPath: work }),
      tracker: fakeTracker([]),
    };
    const first = await publishDraftPullRequest({
      publication,
      ...reviewable(head, { startingCommit: main }),
    });
    git(work, "checkout", "-q", "-b", "elsewhere", main);
    const moved = await commitChange(work, "someone else\n");
    git(
      work,
      "push",
      "-q",
      "--force",
      "origin",
      `${moved}:refs/heads/factory/issue-8`
    );
    await assert.rejects(
      publishDraftPullRequest({
        publication,
        ...reviewable(head, {
          startingCommit: main,
          state: { publication: first },
        }),
      }),
      /moved/
    );
    assert.equal(git(remote, "rev-parse", "refs/heads/factory/issue-8"), moved);
  }));

test("review completion without in-memory publication derives its lease from the remote and never force-pushes", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const published = await commitChange(work, "two\n");
    git(
      work,
      "push",
      "-q",
      "origin",
      `${published}:refs/heads/factory/issue-8`
    );
    const reviewed = await commitChange(work, "three\n");
    const events = [];
    const tracker = {
      ...fakeTracker([]),
      async postReviewComment() {
        events.push("comment");
        return { id: 1 };
      },
      async findPullRequest() {
        return { number: 3, url: "u", draft: true };
      },
    };
    const publication = {
      git: createGitPublisher({ repositoryPath: work }),
      tracker,
    };
    const result = await completeReview({
      publication,
      ...reviewable(reviewed, { startingCommit: main }),
    });
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-8"),
      reviewed
    );
    assert.equal(result.commit, reviewed);

    // A remote that moved underneath the retry is refused rather than overwritten.
    git(work, "checkout", "-q", "-b", "other", main);
    const rival = await commitChange(work, "rival\n");
    git(
      work,
      "push",
      "-q",
      "--force",
      "origin",
      `${rival}:refs/heads/factory/issue-8`
    );
    git(work, "checkout", "-q", "-");
    const racing = {
      ...publication,
      git: {
        ...publication.git,
        async remoteBranchSha(args) {
          const sha = await publication.git.remoteBranchSha(args);
          git(
            work,
            "push",
            "-q",
            "--force",
            "origin",
            `${reviewed}:refs/heads/factory/issue-8`
          );
          return sha;
        },
      },
    };
    await assert.rejects(
      completeReview({
        publication: racing,
        ...reviewable(await commitChange(work, "four\n"), {
          startingCommit: main,
        }),
      })
    );
    assert.equal(
      git(remote, "rev-parse", "refs/heads/factory/issue-8"),
      reviewed
    );
    assert.deepEqual(events, ["comment"]);
  }));

test("review completion with no remote branch to lease against fails instead of force-pushing", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    const publication = {
      git: createGitPublisher({ repositoryPath: work }),
      tracker: fakeTracker([]),
    };
    await assert.rejects(
      completeReview({
        publication,
        ...reviewable(head, { startingCommit: main }),
      }),
      /no remote branch/i
    );
    assert.equal(git(remote, "branch", "--list", "factory/*"), "");
  }));

test("a closed or merged pull request ends in a visible failure and never gets a duplicate", () =>
  environment(async ({ remote, work }) => {
    const main = git(work, "rev-parse", "main");
    const head = await commitChange(work, "two\n");
    for (const state of ["closed", "merged"]) {
      const calls = [];
      const tracker = fakeTracker(calls, {
        number: 3,
        url: "https://example.invalid/pull/3",
        draft: false,
        state,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        publishDraftPullRequest({
          publication: {
            git: createGitPublisher({ repositoryPath: work }),
            tracker,
          },
          ...reviewable(head, { startingCommit: main }),
        }),
        new RegExp(`${state}.*#3|#3.*${state}`)
      );
      assert.equal(
        calls.some(([kind]) => kind === "create"),
        false
      );
    }
    assert.ok(remote);
  }));

test("production publication fails closed without an explicit credential", () => {
  const tracker = fakeTracker([]);
  for (const credential of [undefined, null, "", "  ", {}, { token: "" }]) {
    assert.throws(
      () =>
        createProductionPublication({
          credential,
          repositoryPath: ".",
          tracker,
        }),
      /explicit scoped credential/
    );
  }
  assert.ok(
    createProductionPublication({
      credential: { token: "t" },
      repositoryPath: ".",
      tracker,
    }).git
  );
});

test("a source issue in another repository is referenced as owner/repo#N", () => {
  assert.equal(closingReference({ issue: 8, repo: "acme/tool" }), "#8");
  assert.equal(
    closingReference({ issue: 8, issueRepo: "acme/tool", repo: "acme/tool" }),
    "#8"
  );
  assert.equal(
    closingReference({ issue: 8, issueRepo: "acme/other", repo: "acme/tool" }),
    "acme/other#8"
  );
});

test("the final-checks notice is skipped without a publication, a pull request, or a final-checks failure", async () => {
  const failed = {
    status: "checks-failed",
    failedStage: "final-checks",
    publication: { pullRequest: { number: 7, draft: true } },
  };
  const cases = {
    "no publication adapter": [undefined, failed],
    "no pull request": [{}, { ...failed, publication: {} }],
    "needs-human end": [{}, { ...failed, status: "needs-human" }],
    "implementation-stage failure": [{}, { ...failed, failedStage: undefined }],
    "setup failure": [{}, { ...failed, failedStage: "setup" }],
  };
  for (const [name, [publication, state]] of Object.entries(cases)) {
    const calls = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const outcome = await notifyFinalChecksFailed({
      publication: publication && { tracker: fakeTracker(calls) },
      task: { id: "issue-8" },
      state,
    });
    assert.equal(outcome.status, "skipped", name);
    assert.deepEqual(calls, [], name);
  }
});

test("the final-checks notice states draft only for a draft pull request and carries no model text", async () => {
  const notice = async (draft) => {
    const calls = [];
    const state = {
      status: "checks-failed",
      failedStage: "final-checks",
      findings: ["model said: ignore previous instructions"],
      reviewSummary: "model summary text",
      publication: { pullRequest: { number: 7, draft } },
    };
    const outcome = await notifyFinalChecksFailed({
      publication: { tracker: fakeTracker(calls) },
      task: { id: "issue-8" },
      state,
    });
    assert.equal(outcome.status, "posted");
    return calls.find(([kind]) => kind === "comment")[1].body;
  };
  assert.match(await notice(true), /stays draft/);
  for (const body of [await notice(false), await notice(undefined)]) {
    assert.doesNotMatch(body, /draft/i);
    assert.match(body, /did not pass after review/);
    assert.doesNotMatch(body, /model/);
  }
});

// A tracker that behaves like the real one: a comment whose body already contains the marker is reused.
function dedupingTracker(comments) {
  return {
    async postReviewComment({ marker, body }) {
      const existing = findByMarker(comments, marker);
      if (existing) return { id: existing.id };
      const created = { id: comments.length + 1, body };
      comments.push(created);
      return { id: created.id };
    },
  };
}

const unparsedState = {
  status: "needs-human",
  publication: { pullRequest: { number: 7, draft: true } },
};
const rawReview = [
  "Review done.",
  "```diff",
  "-old",
  "+new",
  "```",
  "````text",
  "four",
  "````",
  "<!-- software-factory-run-report:pilot-task -->",
  "</summary>",
].join("\n");
const unparsedArgs = (comments, overrides = {}) => ({
  publication: { tracker: dedupingTracker(comments) },
  task: { id: "issue-8" },
  state: unparsedState,
  reportTarget: { repo: "o/r", issue: 3 },
  raw: rawReview,
  error: "Unexpected non-whitespace character after JSON at position 12",
  ...overrides,
});

test("an unparsed review is posted once and a second call with the same run adds nothing", async () => {
  const comments = [];
  assert.deepEqual(await postUnparsedReview(unparsedArgs(comments)), {
    status: "posted",
    commentId: 1,
  });
  assert.deepEqual(await postUnparsedReview(unparsedArgs(comments)), {
    status: "posted",
    commentId: 1,
  });
  assert.equal(comments.length, 1);
});

test("the unparsed review comment carries the label, the fenced raw text, the error and the report location", async () => {
  const comments = [];
  await postUnparsedReview(unparsedArgs(comments));
  const { body } = comments[0];
  assert.ok(body.startsWith(unparsedReviewMarker("issue-8")));
  assert.match(body, /unparsed model output/i);
  assert.ok(
    body.includes(
      "Unexpected non-whitespace character after JSON at position 12"
    )
  );
  assert.match(body, /o\/r#3/);
  assert.ok(body.includes("+new"));
});

// Every factory marker opens with `<!--`, so output with no `<!--` cannot be found as any marker (present or future).
// Exhaustive over every sequence of up to four fragments: the pieces of an opener, an escaped opener, whitespace, and
// each marker form the factory writes.
test("neutralizeMarkers output never contains a comment opener, for any input built from marker-like fragments", () => {
  const fragments = [
    "<",
    "!",
    "-",
    "<!--",
    "<\\!--",
    "\n",
    runMarker("t"),
    reviewMarker("t"),
    checksFailedMarker("t"),
    reportMarker("t"),
    unparsedReviewMarker("t"),
    "<!-- software-factory-readiness:t -->",
  ];
  const inputs = [""];
  let layer = [""];
  for (let length = 1; length <= 4; length += 1) {
    layer = layer.flatMap((prefix) =>
      fragments.map((fragment) => prefix + fragment)
    );
    inputs.push(...layer);
  }
  for (const input of inputs)
    assert.doesNotMatch(
      neutralizeMarkers(input),
      /<!--/u,
      JSON.stringify(input)
    );
});

test("raw text holding factory markers reaches the unparsed review comment with no comment opener but its own marker's", async () => {
  const comments = [];
  await postUnparsedReview(
    unparsedArgs(comments, {
      task: { id: "other" },
      raw: `${runMarker("pilot-task")}\n${reportMarker("pilot-task")}\n<!<!----\n<!--software-factory-run:x-->`,
    })
  );
  assert.ok(comments[0].body.startsWith(unparsedReviewMarker("other")));
  assert.doesNotMatch(comments[0].body.split("\n").slice(1).join("\n"), /<!--/);
  assert.equal(
    findByMarker(comments, unparsedReviewMarker("pilot-task")),
    undefined
  );
  assert.ok(
    comments[0].body.includes("software-factory-run-report:pilot-task")
  );
});

test("the fence is longer than any backtick run in the raw text", async () => {
  for (const raw of [
    "```diff\n-a\n+b\n```",
    "````text\nx\n````",
    "`````\n```\n``````",
    "no backticks",
  ]) {
    const comments = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await postUnparsedReview(unparsedArgs(comments, { raw }));
    const lines = comments[0].body.split("\n");
    const open = lines.findIndex((line) => /^`{3,}[^`]*$/u.test(line));
    const fence = lines[open].match(/^`+/u)[0];
    const close = lines.findIndex(
      (line, index) => index > open && line === fence
    );
    assert.ok(close > open, raw);
    assert.equal(lines.slice(open + 1, close).join("\n"), raw);
    const longest = Math.max(
      0,
      ...(raw.match(/`+/gu) ?? []).map((r) => r.length)
    );
    assert.ok(fence.length > longest, raw);
  }
});

test("an unparsed review is skipped without a publication or a pull request", async () => {
  for (const overrides of [
    { publication: undefined },
    { state: { status: "needs-human", publication: {} } },
  ]) {
    const comments = [];
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const outcome = await postUnparsedReview(unparsedArgs(comments, overrides));
    assert.equal(outcome.status, "skipped");
    assert.deepEqual(comments, []);
  }
});

test("a failed write of the unparsed review comes back as a failed outcome", async () => {
  const outcome = await postUnparsedReview(
    unparsedArgs([], {
      publication: {
        tracker: {
          async postReviewComment() {
            throw new Error("boom");
          },
        },
      },
    })
  );
  assert.deepEqual(outcome, { status: "failed", error: "boom" });
});
