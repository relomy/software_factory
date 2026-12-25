// The labels an implement run writes on its own pull request: `agent:in-progress` from the draft's opening until the run
// or, when an automatic review follows, that review ends; `agent:needs-attention` when the run stops needing the owner.
// Every run goes through the real activity controller (`admitActivity`); only the label transport is a fake.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { admitActivity } from "./activity.ts";
import type { CliOptions } from "./cli-options.ts";
import { automaticReviews, finish } from "./run-outcome.ts";
import { issueActivity } from "./source-association-request.ts";

const IN_PROGRESS = "agent:in-progress";
const ATTENTION = "agent:needs-attention";
const ISSUE = 7;
const PULL_REQUEST = 12;

// One label set per issue or pull request number, as GitHub keeps them.
function fakeLabels() {
  const labels = new Map<number, Set<string>>();
  const of = (number: number) => {
    if (!labels.has(number)) labels.set(number, new Set());
    return labels.get(number)!;
  };
  return {
    of,
    tracker: {
      readIssueLabels: ({ issue }: { issue: number }) =>
        Promise.resolve([...of(issue)]),
      addIssueLabel: ({ issue, label }: { issue: number; label: string }) => {
        of(issue).add(label);
        return Promise.resolve({});
      },
      removeIssueLabel: ({
        issue,
        label,
      }: {
        issue: number;
        label: string;
      }) => {
        of(issue).delete(label);
        return Promise.resolve({});
      },
    },
  };
}

const persistJson = (path: string, saved: unknown) =>
  writeFile(path, JSON.stringify(saved));

// One attempt's activity controller over the saved record in `directory`, with the fake labels as its transport.
function admit(fake: ReturnType<typeof fakeLabels>, directory: string) {
  return admitActivity({
    activity: {
      source: { repo: "o/r", issue: ISSUE },
      clearAttention: true,
      createTracker: () => fake.tracker,
      canonicalDirectory: directory,
    },
    stateDirectory: directory,
    taskId: "task",
    statePath: join(directory, "task.json"),
    persist: persistJson,
  });
}

type Run = {
  status: string;
  pullRequest?: boolean;
  automaticReviewFollows?: boolean;
  reasonKind?: string;
};

// Admits and accepts a run, opens its pull request, ends it as `end` says and finalizes it.
async function implement(
  fake: ReturnType<typeof fakeLabels>,
  directory: string,
  end: Run,
  { openPullRequest = true } = {},
) {
  const statePath = join(directory, "task.json");
  const state: Record<string, unknown> = {
    taskId: "task",
    status: "running",
    events: [],
  };
  const activity = await admit(fake, directory);
  await activity.accept(state);
  const during = openPullRequest
    ? await (async () => {
        state.publication = { pullRequest: { number: PULL_REQUEST } };
        await activity.pullRequestOpened(PULL_REQUEST);
        return [...fake.of(PULL_REQUEST)];
      })()
    : [];
  const { pullRequest: _, ...rest } = end;
  Object.assign(state, rest);
  await persistJson(statePath, state);
  await activity.finalize();
  return { during, state };
}

async function withDirectory(body: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "factory-implement-pr-"));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("the pull request carries in-progress from the opening of the draft, beside the issue's own label", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    const { during } = await implement(fake, directory, {
      status: "human-review",
    });
    assert.deepEqual(during, [IN_PROGRESS]);
  }));

test("an end with no automatic review to follow removes in-progress from both the issue and the pull request", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    await implement(fake, directory, { status: "human-review" });
    assert.deepEqual([...fake.of(ISSUE)], []);
    assert.deepEqual([...fake.of(PULL_REQUEST)], []);
  }));

test("an end followed by an automatic review leaves in-progress on the pull request and removes it from the issue", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    await implement(fake, directory, {
      status: "human-review",
      automaticReviewFollows: true,
    });
    assert.deepEqual([...fake.of(ISSUE)], []);
    assert.deepEqual([...fake.of(PULL_REQUEST)], [IN_PROGRESS]);
  }));

test("an end that needs the owner sets attention on the issue and the pull request, and no in-progress", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    await implement(fake, directory, {
      status: "needs-human",
      reasonKind: "question",
    });
    assert.deepEqual([...fake.of(ISSUE)], [ATTENTION]);
    assert.deepEqual([...fake.of(PULL_REQUEST)], [ATTENTION]);
  }));

test("a later clean end clears attention from both", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    fake.of(ISSUE).add(ATTENTION);
    fake.of(PULL_REQUEST).add(ATTENTION);
    await implement(fake, directory, { status: "human-review" });
    assert.deepEqual([...fake.of(ISSUE)], []);
    assert.deepEqual([...fake.of(PULL_REQUEST)], []);
  }));

test("a run that never opened a pull request writes nothing to one", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    await implement(
      fake,
      directory,
      { status: "needs-human", reasonKind: "question" },
      { openPullRequest: false },
    );
    assert.deepEqual([...fake.of(ISSUE)], [ATTENTION]);
    assert.deepEqual([...fake.of(PULL_REQUEST)], []);
  }));

// A later attempt of the task that finds its draft already published at the current head never opens a pull request
// itself (`publish` is skipped), yet the pull request is still the one its labels end on.
async function laterAttempt(
  fake: ReturnType<typeof fakeLabels>,
  directory: string,
  end: Run,
  { firstEnd }: { firstEnd: Run },
) {
  const statePath = join(directory, "task.json");
  const state: Record<string, unknown> = {
    taskId: "task",
    status: "running",
    events: [],
  };
  const persist = persistJson;
  const first = await admit(fake, directory);
  await first.accept(state);
  state.publication = { pullRequest: { number: PULL_REQUEST } };
  await first.pullRequestOpened(PULL_REQUEST);
  Object.assign(state, firstEnd);
  await persist(statePath, state);
  await first.finalize();
  const during = [...fake.of(PULL_REQUEST)];
  state.status = "running";
  await persist(statePath, state);
  const second = await admit(fake, directory);
  await second.accept(state);
  Object.assign(state, end);
  await persist(statePath, state);
  await second.finalize();
  return { during, state };
}

test("a later attempt that opens no pull request still leaves in-progress on it when the automatic review follows", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    const { during } = await laterAttempt(
      fake,
      directory,
      { status: "human-review", automaticReviewFollows: true },
      { firstEnd: { status: "needs-human", reasonKind: "question" } },
    );
    assert.deepEqual(during, [ATTENTION], "the held end took it off");
    assert.deepEqual([...fake.of(PULL_REQUEST)], [IN_PROGRESS]);
    assert.deepEqual([...fake.of(ISSUE)], []);
  }));

test("a later attempt that opens no pull request removes an in-progress an earlier attempt left on it", () =>
  withDirectory(async (directory) => {
    const fake = fakeLabels();
    // The first attempt never finalized: its label is still on the pull request.
    fake.of(PULL_REQUEST).add(IN_PROGRESS);
    const statePath = join(directory, "task.json");
    const state: Record<string, unknown> = {
      taskId: "task",
      status: "running",
      events: [],
      publication: { pullRequest: { number: PULL_REQUEST } },
    };
    const attempt = await admit(fake, directory);
    await attempt.accept(state);
    state.status = "human-review";
    await persistJson(statePath, state);
    await attempt.finalize();
    assert.deepEqual([...fake.of(PULL_REQUEST)], []);
  }));

// What the engine asks of the receiver's ledger: the pull request is handed to the automatic review only when its
// ledger does not list it yet.
test("an Implement run hands its pull request to the automatic review unless the ledger lists it", () =>
  withDirectory(async (directory) => {
    const ledger = join(directory, "reviews.jsonl");
    const request = (path: string) =>
      issueActivity({
        options: {
          issue: ISSUE,
          runner: "sandcastle",
          automaticReviewLedger: path,
        } as CliOptions,
        writers: undefined,
        sourceIssue: { repo: "o/r", issue: ISSUE },
        createActivityTracker: () => undefined,
      }).reviewFollows!;
    const state = { publication: { pullRequest: { number: PULL_REQUEST } } };
    assert.equal(request(ledger)(state), true, "no ledger yet");
    await writeFile(
      ledger,
      `torn\n${JSON.stringify({ repo: "O/R", pr: 99, event: "started" })}\n`,
    );
    assert.equal(request(ledger)(state), true, "another pull request");
    await writeFile(
      ledger,
      `${JSON.stringify({ repo: "O/R", pr: PULL_REQUEST, event: "finished" })}\n`,
    );
    assert.equal(request(ledger)(state), false, "already reviewed");
    assert.equal(request(ledger)({}), false, "no pull request");
    assert.equal(
      issueActivity({
        options: { issue: ISSUE, runner: "sandcastle" } as CliOptions,
        writers: undefined,
        sourceIssue: { repo: "o/r", issue: ISSUE },
        createActivityTracker: () => undefined,
      }).reviewFollows,
      undefined,
      "no ledger option, no review follows",
    );
  }));

test("only a clean implement end is saved as followed by the automatic review", () =>
  withDirectory(async (directory) => {
    const ends = [
      ["human-review", {}, true],
      ["human-review", { pullRequestReview: {} }, false],
      ["human-review", { publicationRecovered: true }, false],
      ["needs-human", {}, false],
    ] as const;
    await Promise.all(
      ends.map(async ([status, extra, follows], index) => {
        const state = {
          status: "running",
          currentHead: "a".repeat(40),
          reviewedHeads: [],
          history: [],
          events: [],
          publication: { pullRequest: { number: PULL_REQUEST } },
          ...extra,
        };
        automaticReviews.set(state, () => true);
        await (status === "human-review"
          ? finish(join(directory, `end-${index}.json`), state, status)
          : finish(join(directory, `end-${index}.json`), state, status, {
              reasonKind: "question",
              questions: [],
              blocker: null,
            }));
        assert.equal(
          (state as { automaticReviewFollows?: boolean })
            .automaticReviewFollows,
          follows ? true : undefined,
          `${status} ${JSON.stringify(extra)}`,
        );
      }),
    );
  }));
