// The labels of an `update-branch` run, through the real activity tracker (`admitActivity`): only the GitHub label
// transport is a fake. A killed run's saved record is the one the real code saved at admission.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gitChildEnv } from "./git-env.ts";
import { abandonExecution, contentDigest } from "./abandon.ts";
import {
  assertCanonicalAdmission,
  pullRequestTarget,
  type ActivityRequest,
} from "./activity.ts";
import { runStatusCommand } from "./status.ts";
import { runUpdateBranch } from "./update-branch.ts";
import { scenario, seedWith } from "./update-branch-fixture.ts";

type Context = ReturnType<typeof scenario>;

function fakeLabels(initial: string[] = []) {
  const labels = new Set(initial);
  const calls: string[] = [];
  const failing = new Set<string>();
  return {
    labels,
    calls,
    failing,
    tracker: {
      readIssueLabels: () => Promise.resolve([...labels]),
      addIssueLabel: ({ label }: { label: string }) => {
        calls.push(`add ${label}`);
        if (failing.has("add")) return Promise.reject(new Error("HTTP 403"));
        labels.add(label);
        return Promise.resolve({});
      },
      removeIssueLabel: ({ label }: { label: string }) => {
        calls.push(`remove ${label}`);
        labels.delete(label);
        return Promise.resolve({});
      },
    },
  };
}

function activityFor(
  context: Context,
  fake: ReturnType<typeof fakeLabels>,
  warnings: string[] = [],
): ActivityRequest {
  return {
    target: pullRequestTarget("owner/repo", 7),
    review: true,
    clearAttention: true,
    createTracker: () => fake.tracker,
    canonicalDirectory: context.state,
    warn: (message) => warnings.push(message),
  };
}

function run(
  context: Context,
  overrides: Parameters<Context["dependencies"]>[0],
  fake: ReturnType<typeof fakeLabels>,
  warnings?: string[],
) {
  return runUpdateBranch(
    {
      pullRequest: 7,
      repositoryPath: context.checkout,
      stateDirectory: context.state,
    },
    context.dependencies({
      activity: activityFor(context, fake, warnings),
      ...overrides,
    }),
  );
}

async function withScenario(body: (context: Context) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "update-branch-activity-"));
  try {
    await body(scenario(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const behind = (context: Context) => {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "b.txt": "base\n" });
  context.clone();
};
const conflicting = (context: Context) => {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({ "a.txt": seedWith(3, "base line") });
  context.clone();
};
const savedRecords = (context: Context) =>
  readdirSync(context.state).filter((name) =>
    name.startsWith("update-branch-"),
  );

const ATTENTION = "agent:needs-attention";
const WORKING = "agent:in-progress";

test("a run that updates the branch sets agent:in-progress before the merge and clears both labels at its end", () =>
  withScenario(async (context) => {
    behind(context);
    const fake = fakeLabels([ATTENTION]);
    let during: string[] = [];
    const result = await run(
      context,
      {
        runChecks: () => {
          during = [...fake.labels];
          return Promise.resolve({ passed: true });
        },
      },
      fake,
    );
    assert.equal(result.outcome, "updated");
    assert.ok(during.includes(WORKING), "set while the merge is checked");
    assert.deepEqual([...fake.labels], []);
  }));

test("an up-to-date run clears a stale agent:needs-attention", () =>
  withScenario(async (context) => {
    context.onPullRequest({ "b.txt": "changed\n" });
    context.clone();
    const fake = fakeLabels([ATTENTION]);
    assert.equal((await run(context, {}, fake)).outcome, "up-to-date");
    assert.deepEqual([...fake.labels], []);
  }));

const rejectPush = (cwd: string, args: string[]) => {
  if (args[0] === "push") throw new Error("rejected");
  return Promise.resolve(
    execFileSync("git", args, { cwd, env: gitChildEnv() }),
  );
};

for (const [outcome, setup, overrides] of [
  ["needs-human", conflicting, {}],
  [
    "checks-failed",
    behind,
    { runChecks: () => Promise.resolve({ passed: false, detail: "no" }) },
  ],
  ["push-rejected", behind, { network: rejectPush }],
] as const)
  test(`a ${outcome} run leaves agent:needs-attention and no agent:in-progress`, () =>
    withScenario(async (context) => {
      setup(context);
      const fake = fakeLabels();
      const result = await run(context, overrides, fake);
      assert.equal(result.outcome, outcome);
      assert.deepEqual([...fake.labels], [ATTENTION]);
    }));

test("agent:in-progress comes off when the model phase hits its deadline", () =>
  withScenario(async (context) => {
    conflicting(context);
    const fake = fakeLabels();
    const result = await run(
      context,
      {
        resolveConflict: () =>
          Promise.reject(new Error("The phase stopped at its deadline")),
      },
      fake,
    );
    assert.equal(result.outcome, "needs-human");
    assert.deepEqual([...fake.labels], [ATTENTION]);
  }));

test("a push that went through is not reported as nothing pushed when the diff of the resolution cannot be read", () =>
  withScenario(async (context) => {
    conflicting(context);
    const before = context.remoteHead();
    const fake = fakeLabels();
    // The merge's worktree is gone once the push is done, so `git show --remerge-diff` in it fails.
    const network = (cwd: string, args: string[]) => {
      const out = execFileSync("git", args, { cwd, env: gitChildEnv() });
      if (args[0] === "push")
        rmSync(join(context.state, "update-branch"), {
          recursive: true,
          force: true,
        });
      return Promise.resolve(out);
    };
    const result = await run(
      context,
      {
        network,
        resolveConflict: ((request: { worktree: string }) => {
          writeFileSync(
            join(request.worktree, "a.txt"),
            seedWith(3, "both lines"),
          );
          return Promise.resolve({ result: "resolved" });
        }) as never,
      },
      fake,
    );
    assert.notEqual(context.remoteHead(), before, "the branch was pushed");
    assert.equal(result.outcome, "updated");
    assert.deepEqual([...fake.labels], []);
  }));

test("agent:in-progress comes off when the end throws after the record is saved", () =>
  withScenario(async (context) => {
    behind(context);
    const fake = fakeLabels();
    const dependencies = context.dependencies({
      activity: activityFor(context, fake),
    });
    dependencies.tracker.createComment = () =>
      Promise.reject(new Error("comment failed"));
    await assert.rejects(
      runUpdateBranch(
        {
          pullRequest: 7,
          repositoryPath: context.checkout,
          stateDirectory: context.state,
        },
        dependencies,
      ),
      /comment failed/u,
    );
    assert.ok(!fake.labels.has(WORKING));
  }));

test("a label failure does not turn a successful update into a failure", () =>
  withScenario(async (context) => {
    behind(context);
    const fake = fakeLabels();
    fake.failing.add("add");
    const warnings: string[] = [];
    const result = await run(context, {}, fake, warnings);
    assert.equal(result.outcome, "updated");
    assert.equal(result.exitCode, 0);
    assert.ok(warnings.some((line) => line.includes(WORKING)));
  }));

test("a refused request touches no label and saves no record", () =>
  withScenario(async (context) => {
    behind(context);
    context.facts.state = "closed";
    const fake = fakeLabels();
    await assert.rejects(run(context, {}, fake), /not open|closed/iu);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(savedRecords(context), []);
  }));

test("the record saved at admission says running, and the end replaces it with the outcome", () =>
  withScenario(async (context) => {
    behind(context);
    const fake = fakeLabels();
    let during: { status?: string; kind?: string } = {};
    await run(
      context,
      {
        runChecks: () => {
          during = JSON.parse(
            readFileSync(
              join(context.state, savedRecords(context)[0]!),
              "utf8",
            ),
          ) as typeof during;
          return Promise.resolve({ passed: true });
        },
      },
      fake,
    );
    assert.equal(during.kind, "update-branch");
    assert.equal(during.status, "running");
    const ended = JSON.parse(
      readFileSync(join(context.state, savedRecords(context)[0]!), "utf8"),
    ) as { status?: string; updateBranch: { outcome: string } };
    assert.equal(ended.status, undefined);
    assert.equal(ended.updateBranch.outcome, "updated");
  }));

// A killed run: the process is gone after the record said `running`. The lock it left is the stranded lock the
// operator clears by hand once nothing it started is running, as for a Review.
async function killedRun(
  context: Context,
  fake: ReturnType<typeof fakeLabels>,
) {
  behind(context);
  await new Promise<void>((resolve) => {
    run(
      context,
      {
        runChecks: () => {
          resolve();
          return new Promise(() => {});
        },
      },
      fake,
    ).catch(() => {});
  });
  unlinkSync(join(context.state, "active-task.lock"));
  return savedRecords(context)[0]!.slice(0, -5);
}

test("a killed run's record blocks admission, status offers abandon, and abandon clears it", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    const taskId = await killedRun(context, fake);
    await assert.rejects(
      assertCanonicalAdmission({
        stateDirectory: context.state,
        selectedTaskId: "review-9",
      }),
      /unresolved running execution/u,
    );
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      await runStatusCommand(["--state-dir", context.state, "--json"], {
        observeProcess: () => ({ state: "absent" }),
      } as never);
    } finally {
      console.log = log;
    }
    const [task] = (
      JSON.parse(lines.join("\n")) as {
        tasks: { taskId: string; suggestedAbandon?: { args: string[] } }[];
      }
    ).tasks;
    assert.equal(task!.taskId, taskId);
    assert.ok(task!.suggestedAbandon, "status suggests the abandon command");
    const digest = contentDigest(
      readFileSync(join(context.state, `${taskId}.json`), "utf8"),
    );
    await abandonExecution({
      stateDirectory: context.state,
      taskId,
      reason: "the process was killed",
      attestStopped: true,
      expectedDigest: digest,
    });
    await assertCanonicalAdmission({
      stateDirectory: context.state,
      selectedTaskId: "review-9",
    });
    // Abandonment never touches a label: the operator removes agent:in-progress by hand.
    assert.ok(fake.labels.has(WORKING));
  }));
