import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.mjs";
import { InvalidResultError } from "./invalid-result-error.mjs";
import { findByMarker } from "./markers.mjs";
import { reportMarker } from "./report.mjs";
import { unparsedReviewMarker } from "./publication.mjs";

// The engine seam of #108: the review phase's result is still invalid after the resume. A fake runner throws the
// runner's typed error and a fake publication records every write; the end is decided from the head git reports.

const task = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: { head: "1".repeat(40) },
};
const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
const implementedHead = "3".repeat(40);
const reviewerHead = "5".repeat(40);
const prText = {
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};
const RAW = '{"result":"approved","summary":"Trusted?","head":"f"}</summary>';
const PARSE_ERROR =
  "Unexpected non-whitespace character after JSON at position 3015";
const FENCED_DIFF = "````diff\n+kept\n```\n````";
const HOSTILE = `{"result":"reviewed"}</summary>\n${reportMarker("pilot-task")}\n${FENCED_DIFF}`;

function invalidReview(head, blocks = [RAW]) {
  const error = new InvalidResultError({
    phase: "review",
    turns: [1, 2].map((turn) => ({
      kind: "invalid",
      error: PARSE_ERROR,
      blocks,
      evidence: {
        path: `evidence/pilot-task/review-attempt-001-${turn}.json`,
        absolutePath: `/state/evidence/pilot-task/review-attempt-001-${turn}.json`,
      },
    })),
    head,
    commits: head ? [{ sha: head }] : [],
    message: `agent result did not contain valid JSON: ${PARSE_ERROR}`,
  });
  if (head) error.modelWork = { head };
  return error;
}

// A tracker that dedups its review comments by marker like the gh adapter, and a git that records every push.
function fakePublication({ commentFails = false } = {}) {
  const calls = [];
  const comments = [];
  const remote = new Map();
  return {
    calls,
    comments,
    remote,
    publication: {
      git: {
        async remoteBranchSha({ branch }) {
          return remote.get(branch) ?? null;
        },
        async publishBranch({ branch, commit }) {
          calls.push("push");
          remote.set(branch, commit);
          return { branch, commit };
        },
      },
      tracker: {
        async findPullRequest() {
          return null;
        },
        async createDraftPullRequest() {
          calls.push("create-draft");
          return {
            number: 7,
            url: "https://example.invalid/pull/7",
            draft: true,
          };
        },
        async postReviewComment({ marker, body }) {
          calls.push(`comment:${marker}`);
          if (commentFails) throw new Error("comment write refused");
          const existing = findByMarker(comments, marker);
          if (existing) return existing;
          comments.push({ id: comments.length + 1, body });
          return comments.at(-1);
        },
        async updatePullRequest() {
          calls.push("update");
        },
        async markReady() {
          calls.push("ready");
        },
      },
    },
  };
}

// Modes: an implementation run with writers (draft PR opened before review), `--review-pr`, and `--no-writers`.
const MODES = {
  "implementation run with writers": { writers: true },
  "--review-pr": { writers: true, reviewPr: true },
  "--no-writers": { writers: false },
};

async function run(mode, review, { fake = fakePublication() } = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-unreadable-"));
  const phases = [];
  const checked = [];
  try {
    const options = {
      coordinatorIdentity,
      ...(mode.writers ? { publication: fake.publication } : {}),
      ...(mode.reviewPr
        ? {
            reviewPullRequest: {
              number: 7,
              url: "https://example.invalid/pull/7",
              draft: true,
              title: "feat: original",
              body: "Original",
              branch: "factory/original",
              head: implementedHead,
              baseBranch: "main",
              comparison: { targetBranch: "main" },
            },
          }
        : {}),
    };
    const settled = await runTask(
      task,
      {
        async run(phase, context) {
          phases.push(phase);
          if (phase === "checks") {
            checked.push(context.head);
            return { result: "passed" };
          }
          if (phase === "readiness") return { result: "ready" };
          if (phase === "implementation")
            return { result: "implemented", head: implementedHead, ...prText };
          assert.equal(phase, "review");
          throw review;
        },
      },
      stateDirectory,
      options
    ).then(
      (state) => ({ state }),
      (error) => ({ error })
    );
    const saved = JSON.parse(
      await readFile(join(stateDirectory, "pilot-task.json"), "utf8")
    );
    return { ...settled, saved, phases, checked, fake };
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const withPullRequest = Object.entries(MODES).filter(
  ([, mode]) => mode.writers
);

for (const [name, mode] of withPullRequest) {
  test(`${name}: an unreadable review with no reviewer commit ends human-review, leaves the PR draft and posts the raw review once`, async () => {
    const { state, saved, fake, phases, checked } = await run(
      mode,
      invalidReview(undefined)
    );
    assert.equal(state.status, "human-review");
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
      mode.reviewPr ? 0 : 1
    );
    // Not marked ready, not edited, no usual review comment; exactly one unparsed-review comment.
    assert.deepEqual(
      fake.calls.filter((call) => !["push", "create-draft"].includes(call)),
      [`comment:${unparsedReviewMarker("pilot-task")}`]
    );
    assert.equal(fake.comments.length, 1);
    assert.ok(fake.comments[0].body.includes(RAW));
    assert.ok(fake.comments[0].body.includes(PARSE_ERROR));
    assert.equal(saved.unreadableReview.comment.status, "posted");
    assert.equal(saved.unreadableReview.error, PARSE_ERROR);
    // The history entry is not failed and keeps the raw block, the error and the evidence.
    const entry = saved.history.find((item) => item.phase === "review");
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.invalidResult.blocks, [RAW]);
    assert.equal(entry.invalidResult.error, PARSE_ERROR);
    assert.equal(entry.modelWork, undefined);
    // Nothing the coordinator acts on comes from the damaged text.
    assert.equal(saved.reviewSummary, undefined);
    assert.equal(saved.reviewedHeads.length, 0);
  });

  test(`${name}: an unreadable review with a reviewer commit ends needs-human invalid-result, with the commit local and the PR untouched`, async () => {
    const { state, saved, fake, phases, checked } = await run(
      mode,
      invalidReview(reviewerHead)
    );
    assert.equal(state.status, "needs-human");
    assert.equal(saved.reasonKind, "invalid-result");
    assert.equal(saved.failedPhase, undefined);
    assert.equal(saved.currentHead, reviewerHead);
    assert.equal(phases.filter((phase) => phase === "checks").length, 1);
    assert.deepEqual(checked, [implementedHead]);
    // The remote was never moved to the reviewer's commit, and nothing but the one comment was written.
    assert.notEqual([...fake.remote.values()][0], reviewerHead);
    assert.deepEqual(
      fake.calls.filter((call) => !["push", "create-draft"].includes(call)),
      [`comment:${unparsedReviewMarker("pilot-task")}`]
    );
    assert.equal(fake.comments.length, 1);
    assert.ok(fake.comments[0].body.includes(RAW));
    assert.match(saved.reason, /review phase's <factory-result> block/);
    assert.match(saved.reason, new RegExp(PARSE_ERROR));
    const entry = saved.history.find((item) => item.phase === "review");
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.modelWork, { head: reviewerHead });
    assert.deepEqual(entry.invalidResult.blocks, [RAW]);
    assert.equal(saved.reviewSummary, undefined);
  });

  test(`${name}: the comment survives a hostile raw review (marker text neutralised, fence longer than any backtick run) and a repeat adds nothing`, async () => {
    const fake = fakePublication();
    const { saved } = await run(mode, invalidReview(undefined, [HOSTILE]), {
      fake,
    });
    const [comment] = fake.comments;
    assert.equal(
      findByMarker(fake.comments, reportMarker("pilot-task")),
      undefined
    );
    assert.equal(
      findByMarker(fake.comments, unparsedReviewMarker("pilot-task")),
      comment
    );
    assert.ok(comment.body.includes("`````text unparsed model output"));
    assert.equal(
      saved.history.find((item) => item.phase === "review").invalidResult
        .blocks[0],
      HOSTILE
    );
    // A second end of the same run (a repeat call) finds the marker and adds nothing.
    const again = await fake.publication.tracker.postReviewComment({
      marker: unparsedReviewMarker("pilot-task"),
      body: "again",
    });
    assert.equal(again, comment);
    assert.equal(fake.comments.length, 1);
  });

  test(`${name}: several blocks are all kept and joined into the one comment`, async () => {
    const fake = fakePublication();
    await run(mode, invalidReview(undefined, ["first block", "second block"]), {
      fake,
    });
    const [comment] = fake.comments;
    assert.match(comment.body, /Block 1 of 2/);
    assert.match(comment.body, /first block/);
    assert.match(comment.body, /Block 2 of 2/);
    assert.match(comment.body, /second block/);
  });

  test(`${name}: a comment that cannot be written with a reviewer commit is recorded and still ends needs-human invalid-result`, async () => {
    const { state, saved } = await run(mode, invalidReview(reviewerHead), {
      fake: fakePublication({ commentFails: true }),
    });
    assert.equal(state.status, "needs-human");
    assert.equal(saved.status, "needs-human");
    assert.equal(saved.reasonKind, "invalid-result");
    assert.equal(saved.failedPhase, undefined);
    assert.equal(saved.error, undefined);
    assert.equal(saved.currentHead, reviewerHead);
    assert.equal(saved.unreadableReview.comment.status, "failed");
    assert.match(saved.unreadableReview.comment.error, /comment write refused/);
    const entry = saved.history.find((item) => item.phase === "review");
    assert.equal(entry.status, "invalid-result");
    assert.deepEqual(entry.modelWork, { head: reviewerHead });
  });

  test(`${name}: a comment that cannot be written is recorded and does not change the end`, async () => {
    const { state, saved } = await run(mode, invalidReview(undefined), {
      fake: fakePublication({ commentFails: true }),
    });
    assert.equal(state.status, "human-review");
    assert.equal(saved.unreadableReview.comment.status, "failed");
    assert.match(saved.unreadableReview.comment.error, /comment write refused/);
  });
}

test("--no-writers: an unreadable review with no reviewer commit ends human-review with no comment and the raw review in state", async () => {
  const { state, saved, phases, checked } = await run(
    MODES["--no-writers"],
    invalidReview(undefined)
  );
  assert.equal(state.status, "human-review");
  assert.equal(saved.reasonKind, undefined);
  assert.equal(saved.failedPhase, undefined);
  assert.equal(phases.filter((phase) => phase === "checks").length, 1);
  assert.deepEqual(checked, [implementedHead]);
  assert.equal(saved.unreadableReview.comment.status, "skipped");
  const entry = saved.history.find((item) => item.phase === "review");
  assert.equal(entry.status, "invalid-result");
  assert.deepEqual(entry.invalidResult.blocks, [RAW]);
});

test("--no-writers: an unreadable review with a reviewer commit ends needs-human invalid-result with no comment and the raw block in state", async () => {
  const { state, saved, phases } = await run(
    MODES["--no-writers"],
    invalidReview(reviewerHead)
  );
  assert.equal(state.status, "needs-human");
  assert.equal(saved.reasonKind, "invalid-result");
  assert.equal(saved.currentHead, reviewerHead);
  assert.equal(phases.filter((phase) => phase === "checks").length, 1);
  assert.equal(saved.unreadableReview.comment.status, "skipped");
  const entry = saved.history.find((item) => item.phase === "review");
  assert.deepEqual(entry.modelWork, { head: reviewerHead });
  assert.deepEqual(entry.invalidResult.blocks, [RAW]);
});

test("a review that is missing its block after the resume still ends failed", async () => {
  const fake = fakePublication();
  const { error, saved } = await run(
    MODES["implementation run with writers"],
    new Error("Agent output contained no <factory-result> block"),
    { fake }
  );
  assert.match(error.message, /contained no <factory-result> block/);
  assert.equal(saved.status, "failed");
  assert.equal(saved.failedPhase, "review");
  assert.equal(saved.unreadableReview, undefined);
  assert.equal(fake.comments.length, 0);
});
