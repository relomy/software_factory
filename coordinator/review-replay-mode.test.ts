// `review --replay`: a review of a pull request's head that reads GitHub and writes nothing there. Parsing, admission
// of open, closed and merged pull requests, the head, the marker, the structural no-write guarantee, the local fix,
// the record and the lease.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGhTracker } from "./gh.ts";
import { replayPullRequestReader } from "./cli.ts";
import type { TrustPolicy } from "./trusted-text.ts";
import {
  PULL_REQUEST_TRACKER_METHODS,
  pullRequestReader,
} from "./review-replay-reader.ts";
import { REVIEW_USAGE, parseReviewArguments } from "./review-request.ts";
import {
  commitFile,
  reviewRecords,
  runCli,
  SAVED_ID,
  snapshot,
  withReviewRequest,
} from "./review-request-fixture.ts";
import type { CreatePullRequestReader } from "./review-admission.ts";
import type {
  ReviewRequestDeps,
  ReviewRequestFixture,
} from "./review-request-fixture.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  environment,
  fakeTracker,
  prText,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";
import { composeRunRecord } from "./run-record.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

type Reader = Awaited<ReturnType<CreatePullRequestReader>>;

const SHA = "a".repeat(40);

test("the review arguments take --replay and, only with it, --head", () => {
  assert.deepEqual(parseReviewArguments(["--pr", "7", "--replay"]), {
    pullRequest: 7,
    runArguments: [],
    replay: true,
    head: undefined,
  });
  assert.deepEqual(
    parseReviewArguments(["--replay", "--head", SHA, "--pr", "7"]),
    {
      pullRequest: 7,
      runArguments: [],
      replay: true,
      head: SHA,
    },
  );
  assert.throws(() => parseReviewArguments(["--replay"]), /--pr is required/u);
  assert.throws(
    () => parseReviewArguments(["--pr", "7", "--head", SHA]),
    /--head requires --replay/u,
  );
  assert.throws(
    () => parseReviewArguments(["--pr", "7", "--replay", "--head", "nope"]),
    /--head requires a full commit sha/u,
  );
  for (const refused of [["--no-writers"], ["--task", "t.json"]])
    assert.throws(
      () => parseReviewArguments(["--pr", "7", "--replay", ...refused]),
      /is not accepted by review/u,
    );
  assert.match(REVIEW_USAGE, /--replay/u);
  assert.match(REVIEW_USAGE, /--head <sha>/u);
});

// Every method of the tracker is classified: a new one fails the test below until it is placed in `read` or `write`.
const TRACKER_WRITES = [
  "createComment",
  "updateComment",
  "createIssue",
  "closeIssue",
  "addIssueLabel",
  "removeIssueLabel",
  "createDraftPullRequest",
  "updatePullRequest",
  "postReviewComment",
  "postInlineReview",
  "markReady",
  "markDraft",
  "lockConversation",
];
const TRACKER_READS = [
  "listComments",
  "listIssuesCreatedBy",
  "readIssueLabels",
  "findPullRequest",
  "getPullRequest",
  "getPullRequestBodyAsOfHead",
  "readPullRequestDiffLines",
  "readDiscussion",
];

test("every method of the gh tracker is classified as a read or a write, and a replay reads only the pull request", () => {
  const methods = Object.keys(
    createGhTracker({ repo: "o/r", gh: async () => "", secrets: () => [] }),
  ).sort();
  assert.deepEqual(methods, [...TRACKER_READS, ...TRACKER_WRITES].sort());
  assert.deepEqual(
    [...PULL_REQUEST_TRACKER_METHODS],
    ["getPullRequest", "getPullRequestBodyAsOfHead"],
  );
  for (const method of PULL_REQUEST_TRACKER_METHODS)
    assert.ok(TRACKER_READS.includes(method));
  const reader = pullRequestReader({
    getPullRequest: async () => ({ number: 1 }),
    getPullRequestBodyAsOfHead: async () => ({ number: 1 }),
    postReviewComment: async () => assert.fail("a write"),
  });
  assert.equal(
    (reader as Record<string, unknown>).postReviewComment,
    undefined,
  );
  assert.deepEqual(Object.keys(reader), [...PULL_REQUEST_TRACKER_METHODS]);
});

test("the production wiring hands a replay a reader over the session's gh that exposes only the pull request read", async () => {
  await withReviewRequest({}, async (fixture) => {
    const calls: string[][] = [];
    const gh = async (args: string[]) => {
      calls.push(args);
      return "{}";
    };
    const reader = await replayPullRequestReader(
      { gh, secrets: () => [] },
      async (): Promise<TrustPolicy> => ({}),
    )({ repositoryPath: fixture.repository });
    assert.deepEqual(Object.keys(reader), [...PULL_REQUEST_TRACKER_METHODS]);
    await reader.getPullRequest({ number: 7 }).catch(() => undefined);
    assert.ok(calls.length > 0, "the read goes through the session's gh");
    assert.deepEqual(
      calls.map((call) => call.slice(0, 2).join(" ")),
      ["pr view", "api repos/o/r/issues/7"],
    );
  });
});

test("main reads a replay's pull request through the reader over the session's gh, and no write call appears", () =>
  withReviewRequest({}, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const calls: string[][] = [];
    const gh = async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr")
        return JSON.stringify({
          number: 7,
          url: "https://github.com/o/r/pull/7",
          isDraft: true,
          state: "OPEN",
          headRefName: `factory/${SAVED_ID}`,
          headRefOid: fixture.prHead,
          baseRefName: "main",
          isCrossRepository: false,
          title: "t",
          body: `Summary\n\n<!-- software-factory-run:${SAVED_ID} -->\nCloses #999\n`,
        });
      return JSON.stringify({ user: { login: "operator", type: "User" } });
    };
    const { createPullRequestReader: _injected, ...production } = deps;
    const out = await runCli(
      fixture.args("--state-dir", await stateDirectory(), "--replay"),
      {
        ...production,
        gh,
      } as ReviewRequestDeps,
    );
    const seen = calls.map((call) => call.slice(0, 2).join(" "));
    assert.ok(seen.includes("pr view"), `gh was reached: ${out.err.join()}`);
    for (const call of calls)
      assert.ok(
        (call[0] === "pr" && call[1] === "view") ||
          (call[0] === "api" && !call.includes("-X")),
        `a read: ${call.join(" ")}`,
      );
  }));

interface Counters {
  writes: string[];
  writers: number;
  activityTrackers: number;
  phases: string[];
}

// Deps for a replay: the writers, the activity tracker, the git publisher and every tracker write throw and are counted;
// only the pull request read works. `fix` makes the review commit one file, the way a reviewer fix would.
async function replayDeps(
  fixture: ReviewRequestFixture,
  { fix = false }: { fix?: boolean } = {},
) {
  const { tracker: source } = await fixture.deps.createWriters();
  assert.ok("getPullRequest" in source);
  const pr = await (source as Reader).getPullRequest({ number: 7 });
  const counters: Counters = {
    writes: [],
    writers: 0,
    activityTrackers: 0,
    phases: [],
  };
  const writes = Object.fromEntries(
    TRACKER_WRITES.map((method) => [
      method,
      async () => {
        counters.writes.push(method);
        throw new Error(`write ${method}`);
      },
    ]),
  );
  const tracker = {
    ...writes,
    getPullRequest: async () => pr,
    getPullRequestBodyAsOfHead: async () => ({
      body: "body before the commit",
      source: "as-of-head" as const,
    }),
  };
  const deps: ReviewRequestDeps = {
    ...fixture.deps,
    createWriters: async () => {
      counters.writers += 1;
      throw new Error("a replay builds no writers");
    },
    createActivityTracker: async () => {
      counters.activityTrackers += 1;
      throw new Error("a replay builds no activity tracker");
    },
    createPullRequestReader: async () => pullRequestReader(tracker),
    createPhaseRunner: async () => ({
      async run(phase: string, context: { currentHead: string }) {
        counters.phases.push(phase);
        if (phase === "checks") return { result: "passed" };
        assert.equal(phase, "review");
        if (!fix)
          return {
            result: "reviewed",
            reviewedHead: context.currentHead,
            head: context.currentHead,
            summary: "ok",
            ...prTextFields,
          };
        git(
          fixture.repository,
          "checkout",
          "-q",
          "-b",
          "fix",
          context.currentHead,
        );
        const head = await commitFile(
          fixture.repository,
          "fix.txt",
          "f",
          "fix",
        );
        git(fixture.repository, "checkout", "-q", "main");
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head,
          summary: "fixed",
          ...prTextFields,
        };
      },
    }),
  };
  return { deps, counters };
}

const stateDirectory = () => mkdtemp(join(tmpdir(), "replay-state-"));

// The ended-run JSON a CLI run printed first.
const printed = (out: { out: string[] }) =>
  JSON.parse(out.out[0]!) as {
    runId: string;
    taskId: string;
    stateFile: string;
    activity?: { skipReason?: string };
    runRecord: Record<string, unknown>;
  };

for (const state of ["open", "closed", "merged"])
  test(`a replay of a ${state} pull request starts a run and reaches the review phase${state === "open" ? "" : ", where a normal review refuses it"}`, () =>
    withReviewRequest({ pr: { state } }, async (fixture) => {
      const { deps, counters } = await replayDeps(fixture);
      const dir = await stateDirectory();
      const out = await runCli(
        fixture.args("--state-dir", dir, "--replay"),
        deps,
      );
      assert.equal(out.thrown, undefined);
      assert.deepEqual(counters.phases, ["checks", "review"]);
      assert.equal(printed(out).runRecord.operation, "review");
      if (state === "open") return;
      const refused = await runCli(
        fixture.args("--state-dir", await stateDirectory()),
        fixture.deps,
      );
      assert.equal(refused.code, 4);
      assert.match(refused.err.join("\n"), /only an open pull request/u);
    }));

test("a replay's head is the pull request's recorded head, or the --head sha", () =>
  withReviewRequest({}, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const first = printed(
      await runCli(
        fixture.args("--state-dir", await stateDirectory(), "--replay"),
        deps,
      ),
    );
    assert.equal(first.runRecord.startingRevision, fixture.prHead);
    assert.equal("replayHead" in first.runRecord, false);

    git(fixture.repository, "checkout", "-q", `factory/${SAVED_ID}`);
    const later = await commitFile(
      fixture.repository,
      "later.txt",
      "l",
      "later",
    );
    git(fixture.repository, "checkout", "-q", "main");
    const second = printed(
      await runCli(
        fixture.args(
          "--state-dir",
          await stateDirectory(),
          "--replay",
          "--head",
          later,
        ),
        deps,
      ),
    );
    assert.equal(second.runRecord.startingRevision, later);
    assert.equal(second.runRecord.replay, true);
    assert.equal(second.runRecord.replayHead, later);
  }));

test("a replay of a merged pull request whose branch is gone fetches the head from refs/pull/<n>/head", () =>
  withReviewRequest({ pr: { state: "merged" } }, async (fixture) => {
    git(fixture.remote, "update-ref", "refs/pull/7/head", fixture.prHead);
    git(fixture.remote, "update-ref", "-d", `refs/heads/factory/${SAVED_ID}`);
    git(fixture.repository, "branch", "-q", "-D", `factory/${SAVED_ID}`);
    git(
      fixture.repository,
      "update-ref",
      "-d",
      `refs/remotes/origin/factory/${SAVED_ID}`,
    );
    git(fixture.repository, "reflog", "expire", "--expire=now", "--all");
    git(fixture.repository, "gc", "-q", "--prune=now");
    assert.throws(() =>
      git(fixture.repository, "cat-file", "-e", `${fixture.prHead}^{commit}`),
    );
    const { deps } = await replayDeps(fixture);
    const out = await runCli(
      fixture.args("--state-dir", await stateDirectory(), "--replay"),
      deps,
    );
    assert.equal(out.thrown, undefined);
    assert.equal(printed(out).runRecord.startingRevision, fixture.prHead);
    git(fixture.repository, "cat-file", "-e", `${fixture.prHead}^{commit}`);
  }));

test("a head that cannot be fetched refuses the run naming the sha", () =>
  withReviewRequest({}, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const out = await runCli(
      fixture.args(
        "--state-dir",
        await stateDirectory(),
        "--replay",
        "--head",
        SHA,
      ),
      deps,
    );
    assert.match(String((out.thrown as Error)?.message), new RegExp(SHA, "u"));
  }));

test("a replay of a factory-marked pull request with an empty state directory runs with no saved association; a normal review refuses", () =>
  withReviewRequest({ record: null }, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const dir = await stateDirectory();
    const out = await runCli(
      fixture.args("--state-dir", dir, "--replay"),
      deps,
    );
    assert.equal(out.thrown, undefined);
    const saved = JSON.parse(
      await readFile(printed(out).stateFile, "utf8"),
    ) as {
      sourceAssociation: unknown;
      pullRequestReview: { factoryOwned: boolean };
    };
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 999 });
    assert.equal(saved.pullRequestReview.factoryOwned, false);
    const refused = await runCli(
      fixture.args("--state-dir", dir),
      fixture.deps,
    );
    assert.equal(refused.code, 4);
    assert.match(refused.err.join("\n"), /no saved run record/u);
  }));

test("a saved record that contradicts the pull request still refuses a replay", () =>
  withReviewRequest({ pr: { branch: "factory/other" } }, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const dir = await stateDirectory();
    await writeFile(
      join(dir, `${SAVED_ID}.json`),
      JSON.stringify({
        taskId: SAVED_ID,
        publication: {
          branch: `factory/${SAVED_ID}`,
          pullRequest: { number: 7, url: "https://github.com/o/r/pull/7" },
        },
      }),
    );
    const out = await runCli(
      fixture.args("--state-dir", dir, "--replay"),
      deps,
    );
    assert.equal(out.code, 4);
    assert.match(out.err.join("\n"), /is not the saved branch/u);
  }));

test("a replay without --state-dir refuses and never touches the canonical state directory", () =>
  withReviewRequest({}, async (fixture) => {
    const { deps, counters } = await replayDeps(fixture);
    const out = await runCli(fixture.args("--replay"), deps);
    assert.match(String((out.thrown as Error)?.message), /--state-dir/u);
    assert.deepEqual(counters.phases, []);
    assert.deepEqual(await reviewRecords(fixture.canonical), []);
  }));

test("a saved record that cannot be parsed refuses a replay, as a contradicting one does", () =>
  withReviewRequest({}, async (fixture) => {
    const { deps, counters } = await replayDeps(fixture);
    const dir = await stateDirectory();
    await writeFile(join(dir, `${SAVED_ID}.json`), "{ not json");
    const out = await runCli(
      fixture.args("--state-dir", dir, "--replay"),
      deps,
    );
    assert.equal(out.code, 4);
    assert.deepEqual(counters.phases, []);
  }));

test("an unmarked pull request replays; a fork and an untrusted author are refused", async () => {
  await withReviewRequest({ pr: { body: "No marker" } }, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const out = await runCli(
      fixture.args("--state-dir", await stateDirectory(), "--replay"),
      deps,
    );
    assert.equal(out.thrown, undefined);
  });
  for (const pr of [
    { crossRepository: true },
    { author: { login: "stranger", association: "NONE" } },
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
    await withReviewRequest({ pr }, async (fixture) => {
      const { deps, counters } = await replayDeps(fixture);
      const out = await runCli(
        fixture.args("--state-dir", await stateDirectory(), "--replay"),
        deps,
      );
      assert.equal(out.code, 4);
      assert.deepEqual(counters.phases, []);
    });
});

test("a replay with a reviewer fix makes no GitHub write, keeps the fix local and leaves the origin branch unchanged", () =>
  withReviewRequest({}, async (fixture) => {
    const { deps, counters } = await replayDeps(fixture, { fix: true });
    const before = git(fixture.remote, "rev-parse", `factory/${SAVED_ID}`);
    const dir = await stateDirectory();
    const out = await runCli(
      fixture.args("--state-dir", dir, "--replay"),
      deps,
    );
    assert.equal(out.thrown, undefined);
    assert.deepEqual(counters.writes, []);
    assert.equal(counters.writers, 0);
    assert.equal(counters.activityTrackers, 0);
    assert.equal(
      git(fixture.remote, "rev-parse", `factory/${SAVED_ID}`),
      before,
    );
    const summary = printed(out);
    const saved = JSON.parse(await readFile(summary.stateFile, "utf8")) as {
      currentHead: string;
      report: { status: string };
    };
    assert.notEqual(saved.currentHead, fixture.prHead, "the fix is recorded");
    assert.equal(saved.report.status, "not-published");
    assert.ok(
      out.out.some((line) =>
        line.includes("--- Run report (not published) ---"),
      ),
    );
  }));

test("a replay writes its record, summary and lease under --state-dir, skips the label, and leaves the canonical directory alone", async () => {
  await withReviewRequest({}, async (fixture) => {
    const { deps } = await replayDeps(fixture);
    const canonicalBefore = await snapshot(fixture.canonical);
    const dirs = [await stateDirectory(), await stateDirectory()];
    for (const dir of dirs) {
      // The lease each run holds while its review phase runs: in its own state directory, and in no other.
      const leases: Record<string, string | undefined>[] = [];
      const leased: ReviewRequestDeps = {
        ...deps,
        createPhaseRunner: async (...options) => {
          const runner = await deps.createPhaseRunner!(...options);
          return {
            ...runner,
            async run(phase: string, context: { currentHead: string }) {
              if (phase === "review") {
                const held: Record<string, string | undefined> = {};
                for (const other of dirs)
                  // oxlint-disable-next-line eslint/no-await-in-loop -- Read the leases in order.
                  held[other] = await readFile(
                    join(other, "active-task.lock"),
                    "utf8",
                  ).catch(() => undefined);
                leases.push(held);
              }
              return runner.run(phase, context);
            },
          };
        },
      };
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      const out = await runCli(
        fixture.args("--state-dir", dir, "--replay", "--head", fixture.prHead),
        leased,
      );
      assert.equal(out.thrown, undefined);
      assert.equal(leases.length, 1);
      for (const other of dirs)
        if (other === dir)
          assert.equal(
            (JSON.parse(leases[0]![other]!) as { taskId: string }).taskId,
            printed(out).taskId,
          );
        else assert.equal(leases[0]![other], undefined);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      await assert.rejects(readFile(join(dir, "active-task.lock"), "utf8"));
      const summary = printed(out);
      assert.equal(summary.activity?.skipReason, "replay");
      assert.equal(summary.runRecord.replay, true);
      assert.equal(summary.runRecord.schema, 2);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      const text = await readFile(
        join(
          dir,
          "diagnostics",
          summary.taskId,
          `run-summary-${summary.runId}.json`,
        ),
        "utf8",
      );
      const runSummary = JSON.parse(text) as Record<string, unknown>;
      assert.equal(runSummary.replay, true);
      assert.equal(runSummary.replayHead, fixture.prHead);
      assert.equal(runSummary.schemaVersion, 1);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      assert.ok((await readdir(dir)).includes(`${summary.taskId}.json`));
    }
    assert.deepEqual(await snapshot(fixture.canonical), canonicalBefore);
    assert.deepEqual(await reviewRecords(fixture.canonical), []);
  });
});

test("a normal review's record and summary carry no replay field", () =>
  withReviewRequest({}, async (fixture) => {
    const out = await runCli(fixture.args(), fixture.deps);
    const [name] = await reviewRecords(fixture.canonical);
    const saved = JSON.parse(
      await readFile(join(fixture.canonical, name!), "utf8"),
    ) as Record<string, unknown>;
    assert.equal("replay" in saved, false);
    assert.ok(out.out.length > 0);
  }));

test("a replay and a normal review of the same input run the same phases and save the same gate fields", () =>
  environment(
    async ({ work, prHead, comparisonFor, stateDirectory: directory }) => {
      const run = async (replay: boolean) => {
        const phases: string[] = [];
        const runner = {
          async run(phase: string, context: { currentHead: string }) {
            phases.push(phase);
            if (phase === "checks") return { result: "passed" };
            return {
              result: "reviewed",
              reviewedHead: context.currentHead,
              head: context.currentHead,
              summary: "ok",
              ...prText,
            };
          },
        };
        const state = await runTask(
          { ...task, id: replay ? "review-replay" : "review-normal" },
          runner,
          directory,
          {
            coordinatorIdentity,
            reviewPullRequest: pullRequest(prHead, comparisonFor()),
            ...(replay
              ? {
                  replay: true,
                  report: { local: true },
                  writerIdentity: { mode: "none" as const },
                }
              : {
                  publication: {
                    git: directPushPublisher({
                      secrets: () => [],
                      repositoryPath: work,
                    }),
                    tracker: fakeTracker([]),
                  },
                }),
          },
        );
        return { phases, record: composeRunRecord(state, {}) };
      };
      const normal = await run(false);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially so shared state and cleanup cannot race.
      const replayed = await run(true);
      assert.deepEqual(replayed.phases, normal.phases);
      assert.deepEqual(replayed.record.review, normal.record.review);
      assert.equal(replayed.record.replay, true);
      assert.equal("replay" in normal.record, false);
    },
  ));
