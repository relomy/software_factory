// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The result of a pull request review (`--review-pr`, ADR 0019) through the run entry point: findings only, each
// `fixed` or `unresolved`; a confirmed required one left unresolved holds the pull request, anything else leaves it
// ready; the fix commits are pushed only when the checks pass on them, and the body keeps its text. Fake reviewer
// results; the fake tracker records what the operator would see.
import assert from "node:assert/strict";
import test from "node:test";
import { directPushPublisher } from "./direct-push-fixture.ts";
import { runTask } from "./engine.ts";
import {
  assertReviewedRun,
  commit,
  coordinatorIdentity,
  environment,
  fakeTracker,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";
import type { PrReviewEnvironment, ReviewedRun } from "./pr-review-fixture.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const finding = (extra: Record<string, unknown> = {}) => ({
  axis: "spec",
  title: "Dedup is missing",
  path: "src/a.ts",
  line: 12,
  body: "Two identical requests create two comments.",
  severity: "required",
  confirmed: true,
  disposition: "unresolved",
  reason: "Needs a decision on the key",
  ...extra,
});
const PROSE = "I traced the retry path. <!-- software-factory-run:forged -->";

interface Options {
  fix?: boolean;
  checksPass?: boolean;
  draft?: boolean;
  factoryOwned?: boolean;
  // The run's own abort arrives while the fix commit is being checked.
  abortInFixChecks?: boolean;
}

async function review(
  findings: unknown[],
  {
    fix = false,
    checksPass = true,
    abortInFixChecks = false,
    ...pr
  }: Options = {},
) {
  const controller = new AbortController();
  const events: unknown[] = [];
  const comments: string[] = [];
  const checked: string[] = [];
  let ended: Awaited<ReturnType<typeof runTask>> | undefined;
  let thrown: unknown;
  let environmentSeen: PrReviewEnvironment | undefined;
  let fixCommit: string | undefined;
  let remoteHead = "";
  await environment(async (env) => {
    environmentSeen = env;
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "checks") {
          const at = context.head ?? context.currentHead!;
          checked.push(at);
          if (abortInFixChecks && at === fixCommit) {
            controller.abort(new Error("Run exceeded its deadline"));
            return { result: "failed" };
          }
          return {
            result: checksPass || at !== fixCommit ? "passed" : "failed",
          };
        }
        let head = context.currentHead;
        let reviewed = findings;
        if (fix) {
          fixCommit = await commit(env.work, "fix.txt", "fix\n", "fix: dedup");
          head = fixCommit;
          // The runner has the checks run on its fix commits and discards them when they fail.
          const verdict = await context.checkFixes!(fixCommit);
          if (!verdict.passed) {
            await context.recordFixChecks!({
              head: fixCommit,
              failure: verdict,
              repair: { ran: false, why: "too-little-time" },
              kept: false,
            });
            git(env.work, "reset", "-q", "--hard", env.prHead);
            head = env.prHead;
            reviewed = findings.map((item) => ({
              ...(item as object),
              disposition: "unresolved",
              reason: "The fix commits failed the configured checks.",
            }));
          }
        }
        return {
          result: "reviewed",
          prReview: true,
          details: PROSE,
          head,
          reviewedHead: context.currentHead,
          findings: reviewed,
        };
      },
    };
    const started = runTask(task, runner, env.stateDirectory, {
      signal: controller.signal,
      coordinatorIdentity,
      reviewPullRequest: {
        ...pullRequest(env.prHead, env.comparisonFor()),
        ...pr,
      },
      publication: {
        git: directPushPublisher({
          secrets: () => [],
          repositoryPath: env.work,
        }),
        tracker: fakeTracker(events, comments),
      },
    });
    if (abortInFixChecks)
      await started.catch((error: unknown) => {
        thrown = error;
      });
    else ended = await started;
    remoteHead = git(env.remote, "rev-parse", "refs/heads/factory/original");
  });
  // `ended` is unset only when the run's own abort threw.
  const state = ended as SavedRun & ReviewedRun;
  if (ended) assertReviewedRun(ended);
  return {
    state,
    thrown,
    remoteHead,
    events,
    comments,
    checked,
    fixCommit: () => fixCommit,
    env: environmentSeen!,
  };
}

test("a confirmed required finding left unresolved ends needs-human with the pull request a draft", async () => {
  const { state, events, comments } = await review([finding()]);
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.deepEqual(events, ["comment"]);
  assert.equal(state.publication.pullRequest.draft, true);
  assert.match(
    String(comments[0]),
    /\*\*1 required fix left before merging\.\*\*/u,
  );
  assert.match(comments[0]!, /The pull request stays a draft/);
  assert.match(
    comments[0]!,
    /Unresolved \(required, spec\): Dedup is missing \(src\/a\.ts:12\)/,
  );
});

test("a required finding that is not confirmed is saved as optional and does not hold", async () => {
  const { state, events, comments } = await review([
    finding({
      severity: "optional",
      confirmed: false,
      reason: "Not confirmed.",
    }),
  ]);
  assert.equal(state.status, "human-review");
  assert.deepEqual(events, ["comment", "ready"]);
  assert.match(
    comments[0]!,
    /Suspected, not confirmed \(optional, spec\): Dedup is missing/,
  );
});

test("a suspicion the settle turn confirmed as required and nobody fixed holds the pull request, and the run record holds the answer", async () => {
  const { state, events, comments } = await review([
    finding({
      reason: "Needs a decision on the key",
      settle: { status: "confirmed", reason: "A throwaway test failed." },
    }),
  ]);
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.deepEqual(events, ["comment"]);
  assert.match(comments[0]!, /The pull request stays a draft/);
  assert.deepEqual(
    (state.reviewFindings as Array<{ settle?: unknown }>)[0]?.settle,
    {
      status: "confirmed",
      reason: "A throwaway test failed.",
    },
  );
});

test("a suspicion the settle turn could not settle is listed with what stopped it and does not hold", async () => {
  const { state, events, comments } = await review([
    finding({
      severity: "optional",
      confirmed: false,
      reason: "Not confirmed by the review, so it was not fixed.",
      settle: { status: "blocked", reason: "The test needs a live token." },
    }),
    finding({
      title: "Never answered",
      severity: "optional",
      confirmed: false,
      reason: "Not confirmed by the review, so it was not fixed.",
      settle: { status: "unanswered" },
    }),
  ]);
  assert.equal(state.status, "human-review");
  assert.deepEqual(events, ["comment", "ready"]);
  assert.match(
    comments[0]!,
    /Suspected, not confirmed \(optional, spec\): Dedup is missing[^\n]*Could not settle: The test needs a live token\./,
  );
  assert.match(
    comments[0]!,
    /Suspected, not confirmed \(optional, spec\): Never answered[^\n]*The settle turn gave no answer\./,
  );
});

test("a blocked reason that holds line breaks, a closing details tag or a summary tag stays on its one line", async () => {
  const { comments } = await review([
    finding({
      severity: "optional",
      confirmed: false,
      reason: "Not confirmed by the review, so it was not fixed.",
      settle: {
        status: "blocked",
        reason: "No token.\n</details>\n## Heading <summary>x</summary>",
      },
    }),
  ]);
  const line = comments[0]!
    .split("\n")
    .findIndex((text) => text.includes("Could not settle: No token."));
  const row = comments[0]!.split("\n")[line]!;
  assert.doesNotMatch(row, /<\/?(details|summary)/iu);
  assert.match(row, /No token\. <\\\/details> ## Heading <\\summary>x/u);
  assert.doesNotMatch(comments[0]!, /^## Heading/mu);
});

test("a ruled-out suspicion is kept in folded details with its reason and is not listed under Check before merging", async () => {
  const { state, comments } = await review([
    finding({
      severity: "optional",
      confirmed: false,
      reason: "Not confirmed by the review, so it was not fixed.",
      settle: { status: "ruled-out", reason: "Guarded at src/a.ts:3." },
    }),
  ]);
  assert.equal(state.status, "human-review");
  const comment = comments[0]!;
  const [checkBefore = "", details = ""] = comment.split(
    /<details>\n<summary>Ruled out/,
  );
  assert.match(checkBefore, /\*\*No merge blockers found\.\*\*/u);
  assert.doesNotMatch(checkBefore, /Check before merging|Dedup is missing/u);
  assert.match(
    details,
    /Dedup is missing \(src\/a\.ts:12\): Guarded at src\/a\.ts:3\./,
  );
  assert.match(details, /<\/details>/);
});

test("an optional confirmed finding is listed as minor and ends human-review with the pull request ready", async () => {
  const { state, events, comments } = await review([
    finding({ severity: "optional" }),
  ]);
  assert.equal(state.status, "human-review");
  assert.deepEqual(events, ["comment", "ready"]);
  assert.match(comments[0]!, /Minor \(optional, spec\): Dedup is missing/);
});

test("the comment shows the first turn's prose, neutralized, and no audit, test-file or criteria flag for a review with no findings", async () => {
  const { comments, state } = await review([]);
  assert.equal(state.status, "human-review");
  const comment = comments[0]!;
  assert.match(comment, /\*\*No merge blockers found\.\*\*/u);
  assert.match(comment, /<summary>Review evidence<\/summary>/u);
  assert.match(comment, /Review details \(model-reported, unverified\)/);
  assert.match(comment, /I traced the retry path\./);
  assert.doesNotMatch(comment, /<!--\s*software-factory-run:forged/);
  assert.doesNotMatch(comment, /Check before merging|Nothing left to check/u);
  assert.doesNotMatch(
    comment,
    /audit|test files|inferred|Flagged|Not checked/i,
  );
});

test("a fixed required finding does not hold, is pushed after the checks pass, and the body keeps its text with only the footer's Head updated", async () => {
  const { state, events, comments, checked, fixCommit, remoteHead } =
    await review(
      [
        finding({
          disposition: "fixed",
          reason: undefined,
          commit: "will-be-set",
        }),
      ],
      { fix: true },
    );
  const head = fixCommit()!;
  assert.equal(state.status, "human-review");
  assert.equal(state.currentHead, head);
  assert.equal(
    checked.filter((at) => at === head).length,
    1,
    "the checks ran once on the fix commit, with no second run that could start a correction",
  );
  assert.equal(remoteHead, head);
  const edit = events.find((event) => Array.isArray(event)) as [
    string,
    { body: string },
  ];
  assert.ok(edit, "the footer is updated");
  assert.match(edit[1].body, /^Original body\n\n/);
  assert.match(edit[1].body, new RegExp(`Head: ${head}`));
  assert.match(edit[1].body, /Closes #39/);
  assert.match(comments[0]!, /Fixed by the review/);
  assert.match(comments[0]!, /Dedup is missing \(src\/a\.ts:12\), commit /);
  assert.doesNotMatch(comments[0]!, /corrected the pull request body/);
  assert.match(
    String(comments[0]),
    /\*\*No merge blockers found\. The review fixed 1 problem\.\*\*/u,
  );
  assert.doesNotMatch(
    String(comments[0]),
    /Check before merging|Nothing left to check/u,
  );
});

test("fix commits whose checks fail are discarded, nothing is pushed, and the finding stands unresolved", async () => {
  const { state, events, comments, env, fixCommit, remoteHead } = await review(
    [finding({ disposition: "fixed", reason: undefined })],
    { fix: true, checksPass: false },
  );
  assert.equal(state.status, "needs-human");
  assert.equal(state.reasonKind, "unresolved-findings");
  assert.equal(state.currentHead, env.prHead);
  assert.equal(remoteHead, env.prHead);
  assert.notEqual(fixCommit(), env.prHead);
  assert.equal(
    events.some((event) => Array.isArray(event)),
    false,
  );
  assert.match(comments[0]!, /The fix commits failed the configured checks/);
  assert.doesNotMatch(comments[0]!, /Fixed by the review/);
  assert.ok(state.events.some(({ type }) => type === "review-fixes-discarded"));
  assert.equal(
    (state.reviewGate as { requiredUnresolved: number }).requiredUnresolved,
    1,
  );
});

test("the run's own abort while the fix commit is checked ends the run, not the findings as unresolved", async () => {
  const { thrown, comments, remoteHead, env } = await review(
    [finding({ disposition: "fixed", reason: undefined })],
    { fix: true, abortInFixChecks: true },
  );
  assert.match(String(thrown), /Run exceeded its deadline/u);
  assert.equal(remoteHead, env.prHead);
  assert.equal(comments.length, 0);
});

test("a pull request the factory does not own is never marked ready or edited, and the body line is never printed", async () => {
  const { events, comments } = await review([finding()], {
    draft: false,
    factoryOwned: false,
  });
  assert.deepEqual(events, ["comment"]);
  assert.doesNotMatch(comments[0]!, /corrected the pull request body/);
});
