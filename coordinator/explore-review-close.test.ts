// The host's closing of a review issue, at the Explore CLI seam: which runs close it, when, and what the run record
// and `status` say about it.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import {
  expiredWhile,
  refuseSecond,
  requestFixture,
  retry,
  REVIEW,
  REVIEW_FOOTER,
  SECOND,
} from "./explore-candidate-fixtures.ts";
import type { ExploreFixture, PhaseContext } from "./explore-fixtures.ts";

test("a review publishes its report, files every candidate, then closes the review issue", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(f.writes, ["comment", "issue", "issue", "close"]);
  assert.deepEqual(f.closed, [9]);
  assert.equal((await f.saved()).reviewIssueClosed, true);
});

test("a review with no candidate publishes its report, files nothing and closes the review issue", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, {
    ...REVIEW,
    candidates: [],
  });
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(f.writes, ["comment", "close"]);
  assert.deepEqual((await f.saved()).candidateIssues, []);
});

test("an ordinary Explore never closes its request issue", async (t) => {
  const f = await requestFixture(t, "Please look.", REVIEW);
  assert.equal(await main(f.args, f.dependencies), 0);
  assert.deepEqual(f.closed, []);
  assert.equal((await f.saved()).reviewIssueClosed, undefined);
});

// A review whose overall deadline expires after it saved a draft, so the draft is published as partial.
async function deadlineReview(f: ExploreFixture, t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run(_phase, context: PhaseContext) {
      await writeFile(
        join(context.draftDirectory, "0001.json"),
        JSON.stringify(REVIEW),
      );
      entered();
      return new Promise(() => {});
    },
  });
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  return running;
}

for (const [name, run] of [
  [
    "failed",
    async (f: ExploreFixture) => {
      f.dependencies.createPhaseRunner = async () => ({
        async run() {
          throw new Error("the model run failed");
        },
      });
      return main(f.args, f.dependencies);
    },
  ],
  ["partial deadline", deadlineReview],
  [
    "unpublished",
    async (f: ExploreFixture) => {
      f.github.createComment = async () => ({});
      return main(f.args, f.dependencies);
    },
  ],
  [
    "partially filed",
    async (f: ExploreFixture) => {
      refuseSecond(f);
      return main(f.args, f.dependencies);
    },
  ],
] as const)
  test(`a ${name} review leaves its issue open and records that`, async (t) => {
    const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
    assert.equal(await run(f, t), 1);
    assert.deepEqual(f.closed, []);
    assert.equal((await f.saved()).reviewIssueClosed, false);
  });

test("a retry that files the remaining candidate then closes the review issue", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  await main(f.args, f.dependencies);
  restore();
  assert.equal(await retry(f), 0);
  assert.deepEqual(f.writes, ["comment", "issue", "issue", "close"]);
  assert.equal((await f.saved()).reviewIssueClosed, true);
});

test("a retry of a closed review neither closes it again nor reopens the question", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  await main(f.args, f.dependencies);
  assert.equal(await retry(f), 0);
  assert.deepEqual(f.closed, [9]);
});

test("a retry records a review issue that is already closed without closing it", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  await main(f.args, f.dependencies);
  restore();
  // The operator closed it by hand in the meantime.
  f.closed.push(9);
  assert.equal(await retry(f), 0);
  assert.deepEqual(f.writes, ["comment", "issue", "issue"]);
  assert.equal((await f.saved()).reviewIssueClosed, true);
});

for (const [name, closeIssue, reason] of [
  [
    "throws",
    async () => {
      throw new Error("HTTP status 502");
    },
    "HTTP status 502",
  ],
  [
    "is not confirmed",
    async () => ({ state: null }),
    "GitHub did not report the issue as closed",
  ],
] as const)
  test(`a close that ${name} fails the run, says what is left and is completed by a retry`, async (t) => {
    const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
    const close = f.github.closeIssue;
    f.github.closeIssue = closeIssue;
    const logged = t.mock.method(console, "error", () => {});
    assert.equal(await main(f.args, f.dependencies), 1);
    const failed = await f.saved();
    assert.equal(failed.publication.status, "published");
    assert.equal(failed.reviewIssueClosed, false);
    assert.equal(
      failed.reviewCloseError,
      `The report is published and every candidate is filed, but review issue #9 is still open (${reason}). Remaining step: run \`explore publish --issue 9 --run-id ${failed.runId}\` with the same --repo and --state-dir.`,
    );
    assert.ok(
      logged.mock.calls.some(
        (call) => call.arguments[0] === failed.reviewCloseError,
      ),
      "the explanation was not printed",
    );
    assert.equal(await retry(f), 1);
    f.github.closeIssue = close;
    assert.equal(await retry(f), 0);
    assert.deepEqual(f.writes, ["comment", "issue", "issue", "close"]);
    assert.equal((await f.saved()).reviewCloseError, undefined);
  });

for (const [name, result] of [
  ["a review with candidates", REVIEW],
  ["a review with no candidate", { ...REVIEW, candidates: [] }],
] as const)
  test(`a retry closes ${name} whose close the deadline cut off`, async (t) => {
    const f = await expiredWhile(
      t,
      ({ github }, entered) => {
        github.closeIssue = async () => {
          entered();
          return new Promise(() => {});
        };
      },
      result,
    );
    const cut = await f.saved();
    assert.equal(cut.terminationReason, "deadline");
    assert.match(
      cut.reviewCloseError!,
      /Before publishing, verify .* then clear `cleanupError` from the saved record and remove the lease file that `status` lists/u,
    );
    // The investigation ended normally, but the run did not.
    assert.equal(await retry(f), 1);
    assert.deepEqual(f.closed, [9]);
    assert.equal((await f.saved()).reviewIssueClosed, true);
  });

test("a retry of a deadline report leaves the review issue open", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  await deadlineReview(f, t);
  t.mock.timers.reset();
  assert.equal(await retry(f), 1);
  assert.deepEqual(f.closed, []);
});

// What `status` reports for the fixture's one run: its saved facts and the printed lines.
async function statusOf(f: ExploreFixture, t: TestContext) {
  const { runId } = await f.saved();
  const output = t.mock.method(console, "log", () => {});
  const status = async (...flags: string[]) => {
    output.mock.resetCalls();
    await main(
      [
        "status",
        "--state-dir",
        join(f.args[2]!, "state"),
        "--task-id",
        runId,
        ...flags,
      ],
      f.dependencies,
    );
    return output.mock.calls
      .map((call) => String(call.arguments[0]))
      .join("\n");
  };
  const { tasks } = JSON.parse(await status("--json")) as {
    tasks: { saved: Record<string, unknown> }[];
  };
  const printed = await status();
  output.mock.restore();
  return { saved: tasks[0]!.saved, printed };
}

test("status shows a closed review issue and the filed issues", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  await main(f.args, f.dependencies);
  const { saved, printed } = await statusOf(f, t);
  assert.equal(saved.reviewIssueClosed, true);
  assert.match(
    printed,
    /Candidate issues: #10 "Deepen config loading", #11 "Give the parser one seam"\n {4}Review issue: closed/u,
  );
});

test("status shows a review issue left open, and why", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, {
    ...REVIEW,
    candidates: [],
  });
  f.github.closeIssue = async () => ({ state: "open" });
  await main(f.args, f.dependencies);
  const { reviewCloseError } = await f.saved();
  const { saved, printed } = await statusOf(f, t);
  assert.equal(saved.reviewIssueClosed, false);
  assert.equal(saved.reviewCloseError, reviewCloseError);
  assert.match(printed, /Candidate issues: none\n {4}Review issue: open\n/u);
  assert.ok(printed.includes(reviewCloseError!), printed);
});

test("the ended run's printed summary records every filed issue and the closure", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const output = t.mock.method(console, "log", () => {});
  await main(f.args, f.dependencies);
  const summary = JSON.parse(
    String(output.mock.calls.at(-1)!.arguments[0]),
  ) as Record<string, unknown>;
  assert.deepEqual(summary.candidateIssues, [
    { title: "Deepen config loading", number: 10 },
    { title: "Give the parser one seam", number: 11 },
  ]);
  assert.equal(summary.reviewIssueClosed, true);
});

test("a retry under another writer leaves the review issue open and says why", async (t) => {
  const f = await requestFixture(t, REVIEW_FOOTER, REVIEW);
  const restore = refuseSecond(f);
  await main(f.args, f.dependencies);
  restore();
  // Both candidates now exist on GitHub, so closing is the only write left.
  const { runId } = await f.saved();
  f.filed.push({
    title: SECOND.title,
    body: `Proposed by Explore run ${runId} from architecture review #9`,
    labels: [],
  });
  const { listIssuesCreatedBy } = f.github;
  f.github.listIssuesCreatedBy = async () => listIssuesCreatedBy("operator");
  f.github.identity = { mode: "gh-fallback", login: "someone-else" };
  assert.equal(await retry(f), 1);
  assert.deepEqual(f.closed, []);
  assert.match(
    (await f.saved()).reviewCloseError!,
    /writer identity changed \(saved gh-fallback operator, current gh-fallback someone-else\)/u,
  );
});
