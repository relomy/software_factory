import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { gitChildEnv } from "./git-env.ts";
import { composeRunRecord } from "./run-record.ts";
import { ReviewRefusal } from "./review-request.ts";
import {
  parseUpdateBranchArguments,
  runUpdateBranch,
  type ConflictRequest,
} from "./update-branch.ts";
import { PR_BRANCH, scenario, seedWith } from "./update-branch-fixture.ts";

function withScenario(
  body: (context: ReturnType<typeof scenario>) => Promise<void>,
) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "update-branch-"));
    try {
      await body(scenario(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const run = (
  context: ReturnType<typeof scenario>,
  dependencies: ReturnType<ReturnType<typeof scenario>["dependencies"]>,
) =>
  runUpdateBranch(
    {
      pullRequest: 7,
      repositoryPath: context.checkout,
      stateDirectory: context.state,
    },
    dependencies,
  );

// A branch that changes line 3 and a base that changes line 3 differently: a real conflict.
function conflicting(context: ReturnType<typeof scenario>) {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "a.txt": seedWith(3, "base line") });
  context.clone();
}

const resolvedBothWays = (request: ConflictRequest) => {
  writeFileSync(
    join(request.worktree, "a.txt"),
    seedWith(3, "pull request line and base line"),
  );
  return Promise.resolve({ result: "resolved" as const });
};

test(
  "update-branch refuses a pull request that review refuses, with review's code",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.clone();
    context.facts.state = "closed";
    await assert.rejects(
      run(context, context.dependencies()),
      (error: unknown) =>
        error instanceof ReviewRefusal && error.code === "not-open",
    );
    context.facts.state = "open";
    context.facts.crossRepository = true;
    await assert.rejects(
      run(context, context.dependencies()),
      (error: unknown) =>
        error instanceof ReviewRefusal && error.code === "cross-repository",
    );
    context.facts.crossRepository = false;
    context.facts.author = {
      login: "stranger",
      association: "NONE",
      type: "User",
    };
    await assert.rejects(
      run(context, context.dependencies()),
      (error: unknown) =>
        error instanceof ReviewRefusal && error.code === "untrusted-author",
    );
  }),
);

test(
  "a head that already contains the base tip is commented on and ends with no model, checks or push",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.clone();
    const before = context.remoteHead();
    const calls: string[] = [];
    const result = await run(
      context,
      context.dependencies({
        runChecks: async () => {
          calls.push("checks");
          return { passed: true };
        },
        resolveConflict: async () => {
          calls.push("model");
          return { result: "resolved" };
        },
      }),
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcome, "up-to-date");
    assert.deepEqual(calls, []);
    assert.equal(context.remoteHead(), before);
    assert.match(context.comments.join("\n"), /already contains/u);
    assert.deepEqual(context.labels, []);
  }),
);

test(
  "a clean merge runs the checks on the merge commit and pushes it with no model",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    const head = context.remoteHead();
    const baseTip = context.onBase({ "b.txt": "b changed\n" });
    context.clone();
    const checked: string[] = [];
    let model = 0;
    const dependencies = context.dependencies({
      runChecks: async (commit) => {
        // Nothing is pushed until the checks have passed.
        assert.equal(context.remoteHead(), head);
        checked.push(commit);
        return { passed: true };
      },
      resolveConflict: async () => {
        model += 1;
        return { result: "resolved" };
      },
    });
    const result = await run(context, dependencies);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcome, "updated");
    assert.equal(model, 0);
    const pushed = context.remoteHead();
    assert.deepEqual(checked, [pushed]);
    assert.equal(
      git(context.origin, "rev-list", "--parents", "-n", "1", pushed),
      `${pushed} ${head} ${baseTip}`,
    );
    assert.equal(
      git(context.origin, "show", `${pushed}:a.txt`),
      seedWith(3, "pull request line").trimEnd(),
    );
    assert.match(context.comments.join("\n"), /Merged/u);
    assert.doesNotMatch(context.comments.join("\n"), /agent:review/u);
    assert.deepEqual(result.record.updateBranch, {
      conflictResolved: false,
      outcome: "updated",
    });
  }),
);

test(
  "a clean merge whose checks fail pushes nothing and flags the pull request",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    const head = context.remoteHead();
    context.onBase({ "b.txt": "b changed\n" });
    context.clone();
    const result = await run(
      context,
      context.dependencies({
        runChecks: async () => ({ passed: false, detail: "lint failed" }),
      }),
    );
    assert.equal(result.exitCode, 2);
    assert.equal(result.outcome, "checks-failed");
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(context.comments.join("\n"), /lint failed/u);
  }),
);

test(
  "a conflict goes to one model phase with the title, description, files and both sides' history; the coordinator commits",
  withScenario(async (context) => {
    context.onPullRequest(
      { "a.txt": seedWith(3, "pull request line") },
      "pr edits line three",
    );
    const head = context.remoteHead();
    const baseTip = context.onBase(
      { "a.txt": seedWith(3, "base line") },
      "base edits line three",
    );
    context.clone();
    const requests: ConflictRequest[] = [];
    const checked: string[] = [];
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async (request) => {
          requests.push(request);
          assert.equal(git(request.worktree, "rev-parse", "HEAD"), head);
          return resolvedBothWays(request);
        },
        runChecks: async (commit) => {
          checked.push(commit);
          return { passed: true };
        },
      }),
    );
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request?.title, "Change line 3");
    assert.equal(request?.body, "Makes line 3 say something else.");
    assert.deepEqual(request?.files, ["a.txt"]);
    assert.match(request?.history.pullRequest ?? "", /pr edits line three/u);
    assert.match(request?.history.base ?? "", /base edits line three/u);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcome, "updated");
    const pushed = context.remoteHead();
    assert.deepEqual(checked, [pushed]);
    assert.equal(
      git(context.origin, "rev-list", "--parents", "-n", "1", pushed),
      `${pushed} ${head} ${baseTip}`,
    );
    assert.equal(
      git(context.origin, "show", `${pushed}:a.txt`),
      seedWith(3, "pull request line and base line").trimEnd(),
    );
    const comment = context.comments.join("\n");
    assert.match(comment, /a\.txt/u);
    assert.match(comment, /pull request line and base line/u);
    assert.match(comment, /agent:review/u);
    assert.deepEqual(result.record.updateBranch, {
      conflictResolved: true,
      outcome: "updated",
    });
  }),
);

test(
  "a long resolution diff is shortened in the comment and says so",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({ "a.txt": seedWith(3, "base line") });
    context.clone();
    await run(
      context,
      context.dependencies({
        resolveConflict: async (request) => {
          const long = Array.from(
            { length: 600 },
            (_, line) => `resolved ${line}`,
          ).join("\n");
          writeFileSync(join(request.worktree, "a.txt"), `${long}\n`);
          return { result: "resolved" };
        },
      }),
    );
    const comment = context.comments.join("\n");
    assert.match(comment, /shortened/u);
    assert.ok(comment.length < 20_000, `${comment.length} characters`);
  }),
);

test(
  "a model that answers needs-human pushes nothing, flags the pull request and puts its question in the comment",
  withScenario(async (context) => {
    conflicting(context);
    const head = context.remoteHead();
    let checks = 0;
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => ({
          result: "needs-human",
          file: "a.txt",
          question: "Should line 3 keep the base wording or the new one?",
        }),
        runChecks: async () => {
          checks += 1;
          return { passed: true };
        },
      }),
    );
    assert.equal(result.exitCode, 3);
    assert.equal(result.outcome, "needs-human");
    assert.equal(checks, 0);
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    const comment = context.comments.join("\n");
    assert.match(comment, /a\.txt/u);
    assert.match(
      comment,
      /Should line 3 keep the base wording or the new one\?/u,
    );
    assert.equal(
      git(context.checkout, "worktree", "list").split("\n").length,
      1,
    );
  }),
);

test(
  "a conflict with no model phase available ends needs-human instead of guessing",
  withScenario(async (context) => {
    conflicting(context);
    const head = context.remoteHead();
    const result = await run(context, context.dependencies());
    assert.equal(result.outcome, "needs-human");
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
  }),
);

const GUARDED = [
  {
    name: "a conflict marker left in a conflicted file",
    resolve: (request: ConflictRequest) => {
      // The file keeps its markers.
      assert.match(
        readFileSync(join(request.worktree, "a.txt"), "utf8"),
        /^<<<<<<< /mu,
      );
      return Promise.resolve({ result: "resolved" as const });
    },
    reason: /conflict marker/u,
  },
  {
    name: "a commit the model made, which moves the merge's parents",
    resolve: (request: ConflictRequest) => {
      writeFileSync(join(request.worktree, "a.txt"), "resolved\n");
      git(request.worktree, "add", "a.txt");
      git(request.worktree, "commit", "-q", "-m", "model commit");
      return Promise.resolve({ result: "resolved" as const });
    },
    reason: /parents|HEAD|committed/u,
  },
  {
    name: "an unmerged path",
    resolve: (request: ConflictRequest) => {
      writeFileSync(join(request.worktree, "a.txt"), "resolved\n");
      const blob = git(request.worktree, "rev-parse", "HEAD:b.txt");
      execFileSync("git", ["update-index", "--index-info"], {
        cwd: request.worktree,
        env: gitChildEnv(),
        input: `100644 ${blob} 1\tb.txt\n100644 ${blob} 2\tb.txt\n`,
      });
      return Promise.resolve({ result: "resolved" as const });
    },
    reason: /unmerged/u,
  },
  {
    name: "a file the model changed outside the conflict",
    resolve: (request: ConflictRequest) => {
      writeFileSync(join(request.worktree, "a.txt"), "resolved\n");
      writeFileSync(join(request.worktree, "b.txt"), "new behaviour\n");
      return Promise.resolve({ result: "resolved" as const });
    },
    reason: /outside/u,
  },
];

for (const guarded of GUARDED) {
  test(
    `nothing is pushed after ${guarded.name}`,
    withScenario(async (context) => {
      conflicting(context);
      const head = context.remoteHead();
      let checks = 0;
      const result = await run(
        context,
        context.dependencies({
          resolveConflict: guarded.resolve,
          runChecks: async () => {
            checks += 1;
            return { passed: true };
          },
        }),
      );
      assert.equal(result.outcome, "needs-human");
      assert.equal(result.exitCode, 3);
      assert.equal(checks, 0);
      assert.equal(context.remoteHead(), head);
      assert.deepEqual(context.labels, ["agent:needs-attention"]);
      assert.match(context.comments.join("\n"), guarded.reason);
    }),
  );
}

test(
  "a resolution whose checks fail pushes nothing",
  withScenario(async (context) => {
    conflicting(context);
    const head = context.remoteHead();
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: resolvedBothWays,
        runChecks: async () => ({ passed: false, detail: "tests failed" }),
      }),
    );
    assert.equal(result.outcome, "checks-failed");
    assert.equal(context.remoteHead(), head);
    assert.deepEqual(result.record.updateBranch, {
      conflictResolved: false,
      outcome: "checks-failed",
    });
  }),
);

test(
  "a pull request head that moved during the run is not overwritten: the push is refused, reported and flagged",
  withScenario(async (context) => {
    conflicting(context);
    let moved = "";
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: resolvedBothWays,
        runChecks: async () => {
          // Someone pushes to the pull request's branch while the checks run.
          context.onPullRequest({ "b.txt": "new work\n" }, "new work");
          moved = context.remoteHead();
          return { passed: true };
        },
      }),
    );
    assert.equal(result.outcome, "push-rejected");
    assert.equal(result.exitCode, 3);
    assert.equal(context.remoteHead(), moved);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
    assert.match(context.comments.join("\n"), /rejected/u);
    assert.equal(result.record.updateBranch?.conflictResolved, false);
  }),
);

test(
  "workflow-file changes from the base end needs-human before any model phase and name the files",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    const head = context.remoteHead();
    context.onBase(
      { ".github/workflows/ci.yml": "name: ci\n" },
      "base changes the workflow",
    );
    context.clone();
    const calls: string[] = [];
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          calls.push("model");
          return { result: "resolved" };
        },
        runChecks: async () => {
          calls.push("checks");
          return { passed: true };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.deepEqual(calls, []);
    assert.equal(context.remoteHead(), head);
    assert.match(context.comments.join("\n"), /\.github\/workflows\/ci\.yml/u);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
  }),
);

test(
  "a merge that reaches a workflow file through a rename ends needs-human before any model phase or checks",
  withScenario(async (context) => {
    // The pull request moves b.txt under .github/workflows/; the base edits b.txt where it was. Git's rename
    // detection applies the edit to the moved file, so the merge changes a workflow the base never touched by path.
    git(context.seed, "switch", "-q", PR_BRANCH);
    mkdirSync(join(context.seed, ".github", "workflows"), { recursive: true });
    git(context.seed, "mv", "b.txt", ".github/workflows/b.yml");
    git(context.seed, "commit", "-q", "-m", "move b under workflows");
    git(context.seed, "push", "-q", "origin", PR_BRANCH);
    const head = context.remoteHead();
    context.onBase({ "b.txt": "b\nbase edit\n" }, "base edits b.txt");
    context.clone();
    const calls: string[] = [];
    const result = await run(
      context,
      context.dependencies({
        resolveConflict: async () => {
          calls.push("model");
          return { result: "resolved" };
        },
        runChecks: async () => {
          calls.push("checks");
          return { passed: true };
        },
      }),
    );
    assert.equal(result.outcome, "needs-human");
    assert.deepEqual(calls, []);
    assert.equal(context.remoteHead(), head);
    assert.match(context.comments.join("\n"), /\.github\/workflows\/b\.yml/u);
    assert.deepEqual(context.labels, ["agent:needs-attention"]);
  }),
);

test(
  "the saved run state records the writer identity the run wrote as",
  withScenario(async (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.clone();
    const dependencies = context.dependencies({
      writerIdentity: { mode: "github-app", login: "relomy-factory[bot]" },
    });
    const result = await run(context, dependencies);
    const saved = JSON.parse(
      readFileSync(join(context.state, `${result.record.runId}.json`), "utf8"),
    ) as { writerIdentity?: unknown };
    assert.deepEqual(saved.writerIdentity, {
      mode: "github-app",
      login: "relomy-factory[bot]",
    });
  }),
);

test(
  "the run record names the operation and whether a conflict was resolved",
  withScenario(async (context) => {
    conflicting(context);
    const dependencies = context.dependencies({
      resolveConflict: resolvedBothWays,
    });
    await run(context, dependencies);
    assert.equal(dependencies.records.length, 1);
    const record = dependencies.records[0] as ReturnType<
      typeof composeRunRecord
    >;
    assert.equal(record.operation, "update-branch");
    assert.equal(record.target.number, 7);
    assert.equal(record.pullRequest, 7);
    assert.equal(record.stopCategory, "completed");
    assert.deepEqual(record.updateBranch, {
      conflictResolved: true,
      outcome: "updated",
    });
  }),
);

test("update-branch takes the same options as review, minus replay", () => {
  assert.deepEqual(
    parseUpdateBranchArguments(["--pr", "7", "--repo", "/checkout"]),
    { pullRequest: 7, runArguments: ["--repo", "/checkout"] },
  );
  assert.throws(
    () => parseUpdateBranchArguments(["--pr", "7", "--replay"]),
    /not accepted by update-branch/u,
  );
  assert.throws(() => parseUpdateBranchArguments(["--repo", "/c"]), /--pr/u);
});

test(
  "the merge is committed on a throwaway worktree: the operator's checkout is left as it was",
  withScenario(async (context) => {
    conflicting(context);
    const before = git(context.checkout, "rev-parse", "HEAD");
    await run(
      context,
      context.dependencies({ resolveConflict: resolvedBothWays }),
    );
    assert.equal(git(context.checkout, "rev-parse", "HEAD"), before);
    assert.equal(git(context.checkout, "status", "--porcelain"), "");
    assert.equal(
      git(context.checkout, "worktree", "list").split("\n").length,
      1,
    );
  }),
);
