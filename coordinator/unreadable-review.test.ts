// What the engine does with a review whose result is still invalid after the resume, in each run mode
// (`unreadable-review-fixture.ts` builds the run).
import assert from "node:assert/strict";
import test from "node:test";
import { findByMarker } from "./markers.ts";
import { reportMarker } from "./report.ts";
import { unparsedReviewMarker } from "./publication.ts";
import { text } from "./shape-parsers.ts";
import {
  fakePublication,
  HOSTILE,
  implementedHead,
  invalidReview,
  MODES,
  PARSE_ERROR,
  RAW,
  reviewerHead,
  run,
} from "./unreadable-review-fixture.ts";
import {
  reviewEntry,
  unreadableReview,
} from "./unreadable-review-record-fixture.ts";

const withPullRequest = Object.entries(MODES).filter(
  ([, mode]) => mode.writers,
);

for (const [name, mode] of withPullRequest) {
  test(`${name}: an unreadable review with no reviewer commit ends human-review, leaves the PR draft and posts the raw review once`, async () => {
    const { state, saved, fake, phases, checked } = await run(
      mode,
      invalidReview(undefined),
    );
    assert.equal(state?.status, "human-review");
    assert.equal(saved.status, "human-review");
    assert.equal(saved.reasonKind, undefined);
    assert.equal(saved.failedPhase, undefined);
    assert.equal(saved.error, undefined);
    assert.equal(saved.currentHead, implementedHead);
    // No final checks (only the pre-review run) and no push beyond the draft's own publication.
    assert.equal(phases.filter((phase) => phase === "checks").length, 1);
    assert.deepEqual(checked, [implementedHead]);
    assert.equal(
      fake.calls.filter((call) => call === "push").length,
      mode.reviewPr ? 0 : 1,
    );
    // Not marked ready, not edited, no usual review comment; exactly one unparsed-review comment.
    assert.deepEqual(
      fake.calls.filter((call) => !["push", "create-draft"].includes(call)),
      [`comment:${unparsedReviewMarker("pilot-task")}`],
    );
    assert.equal(fake.comments.length, 1);
    assert.ok(fake.comments[0]?.body.includes(RAW));
    assert.ok(fake.comments[0]?.body.includes(PARSE_ERROR));
    assert.equal(unreadableReview(saved).comment.status, "posted");
    assert.equal(unreadableReview(saved).error, PARSE_ERROR);
    // The history entry is not failed and keeps the raw block, the error and the evidence.
    const entry = reviewEntry(saved);
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.invalidResult.blocks, [RAW]);
    assert.equal(entry.invalidResult.error, PARSE_ERROR);
    assert.equal(entry.modelWork, undefined);
    // Nothing the coordinator acts on comes from the damaged text.
    assert.equal(saved.reviewSummary, undefined);
    assert.equal(saved.reviewedHeads.length, 0);
  });

  test(`${name}: an unreadable review with a reviewer commit ends failed invalid-result, with the commit local and the PR untouched`, async () => {
    const { state, saved, fake, phases, checked } = await run(
      mode,
      invalidReview(reviewerHead),
    );
    assert.equal(state?.status, "failed");
    assert.equal(saved.reasonKind, "invalid-result");
    assert.equal(saved.failedPhase, undefined);
    assert.equal(saved.currentHead, reviewerHead);
    assert.equal(phases.filter((phase) => phase === "checks").length, 1);
    assert.deepEqual(checked, [implementedHead]);
    // The remote was never moved to the reviewer's commit, and nothing but the one comment was written.
    assert.notEqual([...fake.remote.values()][0], reviewerHead);
    assert.deepEqual(
      fake.calls.filter((call) => !["push", "create-draft"].includes(call)),
      [`comment:${unparsedReviewMarker("pilot-task")}`],
    );
    assert.equal(fake.comments.length, 1);
    assert.ok(fake.comments[0]?.body.includes(RAW));
    assert.match(
      text(saved.reason, "reason"),
      /review phase's <factory-result> block/,
    );
    assert.match(text(saved.reason, "reason"), new RegExp(PARSE_ERROR));
    const entry = reviewEntry(saved);
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.modelWork, { head: reviewerHead });
    assert.deepEqual(entry.invalidResult.blocks, [RAW]);
    assert.equal(saved.reviewSummary, undefined);
  });

  test(`${name}: the comment survives a hostile raw review (marker text neutralised, fence longer than any backtick run)`, async () => {
    const fake = fakePublication();
    const { saved } = await run(mode, invalidReview(undefined, [HOSTILE]), {
      fake,
    });
    const [comment] = fake.comments;
    assert.ok(comment);
    assert.equal(
      findByMarker(fake.comments, reportMarker("pilot-task")),
      undefined,
    );
    assert.equal(
      findByMarker(fake.comments, unparsedReviewMarker("pilot-task")),
      comment,
    );
    assert.ok(comment.body.includes("`````text unparsed model output"));
    assert.equal(reviewEntry(saved).invalidResult.blocks[0], HOSTILE);
    // That a repeat adds nothing is the tracker's job: gh-tracker.test.ts runs the real postUnparsedReview twice through the
    // real tracker over a fake `gh`. This fake tracker dedups by itself, so it could not show it.
  });

  test(`${name}: several blocks are all kept and joined into the one comment`, async () => {
    const fake = fakePublication();
    await run(mode, invalidReview(undefined, ["first block", "second block"]), {
      fake,
    });
    const [comment] = fake.comments;
    assert.ok(comment);
    assert.match(comment.body, /Block 1 of 2/);
    assert.match(comment.body, /first block/);
    assert.match(comment.body, /Block 2 of 2/);
    assert.match(comment.body, /second block/);
  });

  test(`${name}: a comment that cannot be written with a reviewer commit is recorded and still ends failed invalid-result`, async () => {
    const { state, saved } = await run(mode, invalidReview(reviewerHead), {
      fake: fakePublication({ commentFails: true }),
    });
    assert.equal(state?.status, "failed");
    assert.equal(saved.status, "failed");
    assert.equal(saved.reasonKind, "invalid-result");
    assert.equal(saved.failedPhase, undefined);
    assert.equal(saved.error, undefined);
    assert.equal(saved.currentHead, reviewerHead);
    assert.equal(unreadableReview(saved).comment.status, "failed");
    assert.match(
      text(unreadableReview(saved).comment.error, "error"),
      /comment write refused/,
    );
    const entry = reviewEntry(saved);
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.modelWork, { head: reviewerHead });
  });

  test(`${name}: a comment that cannot be written is recorded and does not change the end`, async () => {
    const { state, saved } = await run(mode, invalidReview(undefined), {
      fake: fakePublication({ commentFails: true }),
    });
    assert.equal(state?.status, "human-review");
    assert.equal(unreadableReview(saved).comment.status, "failed");
    assert.match(
      text(unreadableReview(saved).comment.error, "error"),
      /comment write refused/,
    );
  });
}

test("--no-writers: an unreadable review with no reviewer commit ends human-review with no comment and the raw review in state", async () => {
  const { state, saved, phases, checked } = await run(
    MODES["--no-writers"],
    invalidReview(undefined),
  );
  assert.equal(state?.status, "human-review");
  assert.equal(saved.reasonKind, undefined);
  assert.equal(saved.failedPhase, undefined);
  assert.equal(phases.filter((phase) => phase === "checks").length, 1);
  assert.deepEqual(checked, [implementedHead]);
  assert.equal(unreadableReview(saved).comment.status, "skipped");
  const entry = reviewEntry(saved);
  assert.equal(entry.status, "invalid-result");
  assert.deepEqual(entry.invalidResult.blocks, [RAW]);
});

test("--no-writers: an unreadable review with a reviewer commit ends failed invalid-result with no comment and the raw block in state", async () => {
  const { state, saved, phases } = await run(
    MODES["--no-writers"],
    invalidReview(reviewerHead),
  );
  assert.equal(state?.status, "failed");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.equal(saved.currentHead, reviewerHead);
  assert.equal(phases.filter((phase) => phase === "checks").length, 1);
  assert.equal(unreadableReview(saved).comment.status, "skipped");
  const entry = reviewEntry(saved);
  assert.deepEqual(entry.modelWork, { head: reviewerHead });
  assert.deepEqual(entry.invalidResult.blocks, [RAW]);
});

test("a review that is missing its block after the resume still ends failed", async () => {
  const fake = fakePublication();
  const { error, saved } = await run(
    MODES["implementation run with writers"],
    new Error("Agent output contained no <factory-result> block"),
    { fake },
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /contained no <factory-result> block/);
  assert.equal(saved.status, "failed");
  assert.equal(saved.failedPhase, "review");
  assert.equal(saved.unreadableReview, undefined);
  assert.equal(fake.comments.length, 0);
});

for (const [name, mode] of withPullRequest)
  test(`${name}: a list that is unusable after its correction ends as an unreadable review does, and the earlier turns' text is kept`, async () => {
    const error = invalidReview(undefined);
    Object.assign(error, {
      modelWork: { details: "I traced the retry path." },
    });
    const { state, saved, fake } = await run(mode, error);
    assert.equal(state?.status, "human-review");
    assert.equal(saved.reviewDetails, "I traced the retry path.");
    assert.equal(fake.comments.length, 1);
    assert.equal(reviewEntry(saved).status, "invalid-result");
  });
