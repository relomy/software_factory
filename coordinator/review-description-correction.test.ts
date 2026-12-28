// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import {
  completeReview,
  isFactoryText,
  pullRequestBody,
  withTextHash,
} from "./publication.ts";
import {
  commitChange,
  environment,
  fakeTracker,
  reviewable,
  type Call,
} from "./publication-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import type { ReviewFinding } from "./review-findings.ts";
import { reviewGateOf } from "./review-gate.ts";

const OLD = "## Summary\nOld claim.\n\n## Evidence\nE\n\n## Merge Danger\nD";
const NEW =
  "## Summary\nNew claim, as #12.\n\n## Evidence\nE2\n\n## Merge Danger\nD";
const BLOCK =
  "<!-- software-factory:review-screenshots -->\nCaption\n<!-- /software-factory:review-screenshots -->";

const present = (body: string | undefined) => {
  assert.ok(body !== undefined);
  return body;
};

const factoryBody = (text = OLD, supersedes: { number: number }[] = []) =>
  withTextHash(
    pullRequestBody({
      prBody: text,
      task: { id: "issue-8" },
      closes: "#8",
      startingCommit: "abc",
      commit: "old",
      supersedes,
    }),
  );

// A pull request review whose fix moved the head and gave a corrected body. `atStart` is the body the review began
// with, `atWrite` the body read just before the write (a person's edit may lie between).
async function corrected({
  work,
  atStart,
  atWrite = atStart,
  factoryOwned = true,
  readable = true,
  keep = false,
  prBody = NEW,
  findings,
}: {
  work: string;
  atStart: string;
  atWrite?: string;
  factoryOwned?: boolean;
  readable?: boolean;
  keep?: boolean;
  // The text the review gave.
  prBody?: string;
  // The review's saved findings; given, the review is saved as a pull request review's.
  findings?: ReviewFinding[];
}) {
  const main = git(work, "rev-parse", "main");
  git(work, "checkout", "-q", "-b", "factory/issue-8");
  const first = await commitChange(work, "first\n");
  const publisher = directPushPublisher({
    secrets: () => [],
    repositoryPath: work,
    repo: "o/r",
  });
  await publisher.publishBranch({
    branch: "factory/issue-8",
    commit: first,
    startingCommit: main,
  });
  const fixed = await commitChange(work, "fixed\n");
  const pullRequest = { number: 3, url: "u", draft: true, body: atStart };
  const bodies: string[] = [];
  const calls: Call[] = [];
  const tracker = {
    ...fakeTracker(calls, pullRequest),
    async getPullRequest() {
      if (!readable) throw new Error("unreadable");
      return { ...pullRequest, body: atWrite };
    },
    async updatePullRequest({ body }: { body: string }) {
      bodies.push(body);
      return pullRequest;
    },
  };
  const { task, state } = reviewable(fixed, { startingCommit: main });
  const saved = {
    ...state,
    prBody,
    prEditRequired: !keep,
    ...(findings
      ? {
          reviewPrReview: true,
          reviewFindings: findings,
          reviewGate: reviewGateOf({ findings, prReview: true }),
        }
      : {}),
    publication: { branch: "factory/issue-8", commit: first, pullRequest },
    pullRequestReview: {
      factoryOwned,
      targetBranch: "main",
      mergeBase: main,
      head: first,
    },
  };
  await completeReview({
    publication: { git: publisher, tracker, closes: "#8" },
    task,
    state: saved,
  });
  const posted = calls.find(([kind]) => kind === "comment")?.[1];
  assert.ok(isRecord(posted) && typeof posted.body === "string");
  return { body: bodies.at(0), comment: posted.body, fixed, saved };
}

test("a correction replaces the text and the hash together, keeping the footer and the superseded line", () =>
  environment(async ({ work }) => {
    const live = factoryBody(OLD, [{ number: 5 }]);
    const { body, comment, fixed } = await corrected({ work, atStart: live });
    assert.ok(
      present(body).startsWith("## Summary\nNew claim, as Refs #12.\n"),
    );
    assert.match(
      present(body),
      /Refs #5 \(superseded, closed unmerged\)\.\n\n<!-- /u,
    );
    assert.match(present(body), new RegExp(`\\nHead: ${fixed}\\n$`, "u"));
    assert.match(present(body), /\nStarting commit: abc\n/u);
    assert.equal(isFactoryText(body), true);
    assert.match(comment, /corrected the pull request description/u);
  }));

test("a correction keeps the Review screenshots block", () =>
  environment(async ({ work }) => {
    const live = factoryBody(OLD.replace("E\n", `E\n\n${BLOCK}\n`));
    const { body } = await corrected({ work, atStart: live });
    assert.match(
      present(body),
      /software-factory:review-screenshots -->\nCaption/u,
    );
    assert.equal(isFactoryText(body), true);
  }));

test("an edit made while the review ran is kept: only Head is updated, and the comment says why", () =>
  environment(async ({ work }) => {
    const atStart = factoryBody();
    const atWrite = atStart.replace("Old claim.", "A person's edit.");
    const { body, comment, fixed } = await corrected({
      work,
      atStart,
      atWrite,
    });
    assert.ok(present(body).startsWith("## Summary\nA person's edit.\n"));
    assert.match(present(body), new RegExp(`\\nHead: ${fixed}\\n$`, "u"));
    assert.equal(isFactoryText(body), false);
    assert.match(comment, /not applied/u);
    assert.match(comment, /changed while the review ran/u);
  }));

test("text with no hash in its footer keeps its text", () =>
  environment(async ({ work }) => {
    const live = factoryBody().replace(
      /<!-- software-factory-text:[^\n]*\n/u,
      "",
    );
    const { body, comment } = await corrected({ work, atStart: live });
    assert.ok(present(body).startsWith("## Summary\nOld claim.\n"));
    assert.doesNotMatch(present(body), /software-factory-text/u);
    assert.match(comment, /not applied/u);
  }));

test("a live body that cannot be read is not written, and the comment says so", () =>
  environment(async ({ work }) => {
    const { body, comment } = await corrected({
      work,
      atStart: factoryBody(),
      readable: false,
    });
    assert.equal(body, undefined);
    assert.match(comment, /not applied/u);
    assert.match(comment, /footer still names the earlier head/u);
  }));

test("a review with no correction does not write a body it cannot read, and the comment says so", () =>
  environment(async ({ work }) => {
    const { body, comment } = await corrected({
      work,
      atStart: factoryBody(),
      readable: false,
      keep: true,
    });
    assert.equal(body, undefined);
    assert.match(comment, /footer still names the earlier head/u);
    assert.doesNotMatch(comment, /not applied/u);
  }));

for (const keep of [true, false])
  test(`a body whose footer a person removed is left as it is (${keep ? "no correction" : "correction"})`, () =>
    environment(async ({ work }) => {
      const { body, comment } = await corrected({
        work,
        atStart: factoryBody(),
        atWrite: "A person's own text.",
        keep,
      });
      assert.equal(body, undefined);
      assert.doesNotMatch(comment, /corrected the pull request description/u);
      assert.equal(/not applied/u.test(comment), !keep);
    }));

test("a correction that repeats the superseded line does not double it", () =>
  environment(async ({ work }) => {
    const { body } = await corrected({
      work,
      atStart: factoryBody(OLD, [{ number: 5 }, { number: 6 }]),
      prBody: `${NEW}\n\nRefs #5 (superseded, closed unmerged). Refs #6 (superseded, closed unmerged).\n`,
    });
    assert.equal(present(body).match(/Refs #5 \(superseded/gu)?.length, 1);
    assert.equal(isFactoryText(body), true);
  }));

test("a pull request the factory does not own is not written", () =>
  environment(async ({ work }) => {
    const { body } = await corrected({
      work,
      atStart: factoryBody(),
      factoryOwned: false,
    });
    assert.equal(body, undefined);
  }));

test("a review with no correction keeps the text and the old hash", () =>
  environment(async ({ work }) => {
    const live = factoryBody();
    const { body, comment } = await corrected({
      work,
      atStart: live,
      keep: true,
    });
    assert.ok(present(body).startsWith("## Summary\nOld claim.\n"));
    assert.equal(isFactoryText(body), true);
    assert.doesNotMatch(comment, /corrected the pull request description/u);
    assert.doesNotMatch(comment, /not applied/u);
  }));

// A finding the fix turn fixed by correcting the description alone: no commit, and optional.
const byDescription: ReviewFinding = {
  axis: "spec",
  title: "Wrong claim",
  path: "a.ts",
  line: 1,
  body: "The description is wrong.",
  severity: "optional",
  disposition: "fixed",
  confirmed: true,
};
const byCommit: ReviewFinding = {
  ...byDescription,
  title: "Wrong code",
  commit: "abc1234",
};

// The saved findings and the comment of a review whose correction was not applied, and the reason it must give.
const notApplied = (
  run: { readable?: boolean; atWrite?: string },
  reason: RegExp,
) =>
  environment(async ({ work }) => {
    const { comment, saved } = await corrected({
      work,
      atStart: factoryBody(),
      findings: [byDescription, byCommit],
      ...run,
    });
    const [described, committed] = saved.reviewFindings ?? [];
    assert.equal(described?.disposition, "unresolved");
    assert.match(described?.reason ?? "", reason);
    assert.equal(described?.severity, "optional");
    assert.equal(committed?.disposition, "fixed");
    // The saved gate counts what the findings now say: only the finding with a commit is fixed.
    assert.equal(saved.reviewGate?.fixed, 1);
    assert.deepEqual(saved.reviewGate?.fixes, [
      { severity: "optional", mistakeType: null },
    ]);
    assert.doesNotMatch(comment, /Fixed by the review:\*\*\n- Wrong claim/u);
    assert.match(
      comment,
      /Fixed by the review:\*\*\n- Wrong code \(a\.ts:1\)/u,
    );
  });

test("a live body that cannot be read leaves the finding the correction fixed unresolved", () =>
  notApplied({ readable: false }, /could not be read again/u));

test("an edit made while the review ran leaves the finding the correction fixed unresolved", () =>
  notApplied(
    { atWrite: factoryBody().replace("Old claim.", "A person's edit.") },
    /changed while the review ran/u,
  ));

test("a correction that is applied leaves the finding it fixed fixed", () =>
  environment(async ({ work }) => {
    const { saved } = await corrected({
      work,
      atStart: factoryBody(),
      findings: [byDescription],
    });
    assert.equal(saved.reviewFindings?.[0]?.disposition, "fixed");
    assert.equal(saved.reviewGate?.fixed, 1);
  }));
