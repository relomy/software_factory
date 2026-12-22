// Who may clear `agent:needs-attention`: a successful `update-branch` run removes the label only when an earlier
// `update-branch` run on that pull request added it. Every run here goes through the real activity tracker
// (`admitActivity`) and the real `runUpdateBranch`; only the GitHub label transport is a fake. A Review's labels are
// made by the same tracker, with the saved record it writes.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { admitActivity, pullRequestTarget } from "./activity.ts";
import { gitChildEnv } from "./git-env.ts";
import { persist } from "./run-persistence.ts";
import { runUpdateBranch } from "./update-branch.ts";
import { scenario, seedWith } from "./update-branch-fixture.ts";

type Context = ReturnType<typeof scenario>;

const ATTENTION = "agent:needs-attention";

function fakeLabels(initial: string[] = []) {
  const labels = new Set(initial);
  const calls: string[] = [];
  return {
    labels,
    calls,
    tracker: {
      readIssueLabels: () => Promise.resolve([...labels]),
      addIssueLabel: ({ label }: { label: string }) => {
        calls.push(`add ${label}`);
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
type Fake = ReturnType<typeof fakeLabels>;

// Each step is a later moment, as runs on a host are: the saved evidence is ordered by its time.
const later = () => mock.timers.tick(60_000);

async function withScenario(body: (context: Context) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const root = mkdtempSync(join(tmpdir(), "update-branch-attention-"));
  try {
    const context = scenario(root);
    // Behind its base, with no conflict: a run that passes its checks updates it, one that fails them pushes nothing.
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({ "b.txt": "base\n" });
    context.clone();
    await body(context);
  } finally {
    mock.timers.reset();
    rmSync(root, { recursive: true, force: true });
  }
}

const SUCCEEDS = { runChecks: () => Promise.resolve({ passed: true }) };
const FAILS = {
  runChecks: () => Promise.resolve({ passed: false, detail: "no" }),
};

async function updateBranch(
  context: Context,
  fake: Fake,
  overrides: Parameters<Context["dependencies"]>[0],
) {
  later();
  const dependencies = context.dependencies(overrides);
  dependencies.activity = {
    ...dependencies.activity!,
    createTracker: () => fake.tracker,
  };
  const { outcome } = await runUpdateBranch(
    {
      pullRequest: 7,
      repositoryPath: context.checkout,
      stateDirectory: context.state,
    },
    dependencies,
  );
  return outcome;
}

let reviews = 0;
/** A Review of the pull request, as the engine runs it: the tracker clears at admission and decides at the end. */
async function review(
  context: Context,
  fake: Fake,
  status: "failed" | "human-review",
) {
  later();
  reviews += 1;
  const taskId = `review-${reviews}`;
  const statePath = join(context.state, `${taskId}.json`);
  const activity = await admitActivity({
    activity: {
      target: pullRequestTarget("owner/repo", 7),
      review: true,
      clearAttention: true,
      createTracker: () => fake.tracker,
      canonicalDirectory: context.state,
    },
    stateDirectory: context.state,
    taskId,
    statePath,
    persist,
  });
  const saved: Record<string, unknown> = { taskId, status: "running" };
  await activity.accept(saved);
  saved.status = status;
  await persist(statePath, saved);
  later();
  await activity.finalize();
}

const removalsOfAttention = (fake: Fake) =>
  fake.calls.filter((call) => call === `remove ${ATTENTION}`);

test("update-branch failed and added the label, then succeeds: the label is removed", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    assert.equal(await updateBranch(context, fake, FAILS), "checks-failed");
    assert.ok(fake.labels.has(ATTENTION));
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(!fake.labels.has(ATTENTION));
  }));

test("update-branch failed twice in a row, then succeeds: the label is removed", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await updateBranch(context, fake, FAILS);
    await updateBranch(context, fake, FAILS);
    assert.ok(fake.labels.has(ATTENTION));
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(!fake.labels.has(ATTENTION));
  }));

test("a run that fails keeps the label it finds while it works: nothing is cleared at admission", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await updateBranch(context, fake, FAILS);
    let during = false;
    await updateBranch(context, fake, {
      runChecks: () => {
        during = fake.labels.has(ATTENTION);
        return Promise.resolve({ passed: false, detail: "no" });
      },
    });
    assert.ok(during, "the label stays while the second run works");
    assert.deepEqual(removalsOfAttention(fake), []);
  }));

test("a Review set the label, update-branch succeeds: the label is kept", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await review(context, fake, "failed");
    assert.ok(fake.labels.has(ATTENTION));
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(fake.labels.has(ATTENTION));
    assert.deepEqual(removalsOfAttention(fake), []);
  }));

test("a Review set the label, update-branch fails on top of it, then succeeds: the label is kept", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await review(context, fake, "failed");
    assert.equal(await updateBranch(context, fake, FAILS), "checks-failed");
    assert.ok(fake.labels.has(ATTENTION));
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(fake.labels.has(ATTENTION));
  }));

test("update-branch added the label, a later Review cleared it and set it again, then update-branch succeeds: the label is kept", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await updateBranch(context, fake, FAILS);
    await review(context, fake, "failed");
    assert.ok(fake.labels.has(ATTENTION));
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(fake.labels.has(ATTENTION));
  }));

test("update-branch added the label, a Review cleared it, a person set it by hand, then update-branch succeeds: the label is kept", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await updateBranch(context, fake, FAILS);
    await review(context, fake, "human-review");
    assert.ok(!fake.labels.has(ATTENTION));
    fake.labels.add(ATTENTION);
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(fake.labels.has(ATTENTION));
  }));

test("a label with no records at all (set by a person, or its records are gone): the label is kept", () =>
  withScenario(async (context) => {
    const fake = fakeLabels([ATTENTION]);
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(fake.labels.has(ATTENTION));
  }));

test("an older update-branch record that saved no label evidence is no evidence: the label is kept", () =>
  withScenario(async (context) => {
    // The shape `update-branch.ts` saved before the tracker kept a record of its labels: an ended outcome, no `activity`.
    writeFileSync(
      join(context.state, "update-branch-7-aaaaaaaa.json"),
      JSON.stringify({
        kind: "update-branch",
        taskId: "update-branch-7-aaaaaaaa",
        runId: "update-branch-7-aaaaaaaa",
        repo: "owner/repo",
        pullRequest: 7,
        updateBranch: { conflictResolved: false, outcome: "checks-failed" },
      }),
    );
    const fake = fakeLabels([ATTENTION]);
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "updated");
    assert.ok(fake.labels.has(ATTENTION));
  }));

test("an up-to-date run removes a label an earlier update-branch run added", () =>
  withScenario(async (context) => {
    const fake = fakeLabels();
    await updateBranch(context, fake, FAILS);
    // A person pushed the merge by hand: the branch now holds the base tip.
    context.onPullRequest({ "c.txt": "c\n" });
    execFileSync("git", ["merge", "-q", "--no-edit", "origin/main"], {
      cwd: context.seed,
      env: gitChildEnv(),
    });
    execFileSync("git", ["push", "-q", "origin", "HEAD"], {
      cwd: context.seed,
      env: gitChildEnv(),
    });
    execFileSync("git", ["fetch", "-q", "origin"], {
      cwd: context.checkout,
      env: gitChildEnv(),
    });
    assert.equal(await updateBranch(context, fake, SUCCEEDS), "up-to-date");
    assert.ok(!fake.labels.has(ATTENTION));
  }));
