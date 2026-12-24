// The handoff tier at the run seam: what each way of ending `human-review` saves in the run record and reports, with a
// fake runner and fake publication writers.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  gitAt,
  implemented as implementedResult,
} from "./engine-fixtures.ts";
import {
  coordinatorIdentity as recoveryIdentity,
  editedHead,
  read,
  task as recoveryTask,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import { runHandoff, type RunHandoff } from "./handoff-tier.ts";
import { reviewMarker } from "./publication.ts";
import {
  edited,
  implemented,
  prText,
  runReview,
} from "./review-report-fixture.ts";
import { finish } from "./run-outcome.ts";
import type { RunTaskOptions } from "./run-task-types.ts";
import {
  implementedHead,
  invalidReview,
  MODES,
  run,
} from "./unreadable-review-fixture.ts";

const small = [{ path: "coordinator/cli.ts", added: 3, deleted: 1 }];
const reviewed = { result: "reviewed", reviewedHead: implemented } as const;
const FAST_LANE = {
  tier: "fast-lane",
  reasons: [
    "the review verdict is readable",
    "the reviewer committed nothing",
    "no changed path is sensitive or binary",
    "4 changed lines, under the limit of 50",
  ],
};
const handoffOf = (saved: unknown) => (saved as { handoff?: unknown }).handoff;

test("a human-review end records the tier, its reasons and the head in state and shows them in the report", async () => {
  const { status, saved, report } = await runReview(reviewed, {
    mode: "implementation",
    changedFiles: small,
  });
  assert.equal(status, "human-review");
  assert.deepEqual(handoffOf(saved), { ...FAST_LANE, head: implemented });
  assert.ok(
    report.includes(
      [
        `- Handoff tier: fast-lane, for commit ${implemented}`,
        ...FAST_LANE.reasons.map((reason) => `  - ${reason}`),
      ].join("\n"),
    ),
    report,
  );
});

test("a reviewer commit makes the end full-review, for the reviewer's head", async () => {
  const { saved } = await runReview(
    { ...reviewed, head: edited, ...prText },
    { mode: "implementation", changedFiles: small },
  );
  assert.deepEqual(handoffOf(saved), {
    tier: "full-review",
    reasons: [
      "the reviewer committed a change: 1 file, +3/-1 (`coordinator/cli.ts`)",
    ],
    head: edited,
  });
});

test("a resumed run is tiered by the rules saved with it", async () => {
  const handoff = { lineLimit: 4, lintConfigPaths: [], sensitivePaths: [] };
  const { saved, status } = await runReview(reviewed, {
    mode: "implementation",
    changedFiles: small,
    executionConfig: { runner: "fixture", checkCommands: [], handoff },
    failChecks: "every-head",
    resume: reviewed,
  });
  assert.equal(status, "human-review");
  assert.deepEqual(handoffOf(saved), {
    tier: "full-review",
    reasons: ["4 changed lines, not under the limit of 4"],
    head: implemented,
  });
});

test("--no-writers publishes nothing, so the changed files are unknown and the end is full-review", async () => {
  const { report, status } = await runReview(reviewed, { mode: "local" });
  assert.equal(status, "human-review");
  assert.match(report, /- Handoff tier: full-review, for commit/u);
  assert.match(report, /the changed files are unknown/u);
});

test("--no-writers: the end after an approved verdict carries a tier", async () => {
  const state = await withState((stateDirectory) =>
    runTask(
      { id: "verdict-task", input: { head: "1".repeat(40) } },
      {
        async run(phase) {
          if (phase === "implementation") return implementedResult(implemented);
          if (phase === "review")
            return { result: "reviewed", reviewedHead: implemented };
          return { result: "passed" };
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    ),
  );
  assert.equal(state.status, "human-review");
  assert.deepEqual(state.handoff, {
    tier: "full-review",
    reasons: ["the changed files are unknown"],
    head: implemented,
  });
});

test("an unreadable review ends full-review", async () => {
  const { saved } = await run(
    MODES["implementation run with writers"],
    invalidReview(undefined),
  );
  assert.equal(saved.status, "human-review");
  assert.deepEqual(handoffOf(saved), {
    tier: "full-review",
    reasons: ["there is no readable review verdict"],
    head: implementedHead,
  });
});

test("a review-only run has no tier", async () => {
  const { status, saved, report } = await runReview(
    { result: "reviewed", reviewedHead: "1".repeat(40) },
    { changedFiles: small },
  );
  assert.equal(status, "human-review");
  assert.equal(handoffOf(saved), undefined);
  assert.doesNotMatch(report, /Handoff tier/u);
});

test("a publication-recovery end has no review verdict and is full-review", () =>
  withEnvironment(async ({ stateDirectory, source, metadata }) => {
    const activity = {
      source: { repo: "owner/repo", issue: 42 },
      skipReason: "fixture",
    } as RunTaskOptions["activity"];
    const passing = {
      async run(phase: string) {
        if (phase === "implementation") return implementedResult(editedHead);
        return { result: "passed" };
      },
    };
    await assert.rejects(
      runTask(recoveryTask, passing, stateDirectory, {
        coordinatorIdentity: recoveryIdentity,
        activity,
        startFromMain: { repositoryPath: source },
        initializeRunRepository: ({ record }) => record(metadata),
        publication: {
          git: {
            ...gitAt(() => null),
            async publishBranch() {
              throw new Error("push interrupted");
            },
          },
          tracker: {},
        } as RunTaskOptions["publication"],
      }),
      /push interrupted/u,
    );
    const saved = await read(stateDirectory);
    saved.sourceAssociation = activity!.source;
    await writeFile(
      join(stateDirectory, `${recoveryTask.id}.json`),
      JSON.stringify(saved),
    );
    const recovered = await runTask(
      {
        ...recoveryTask,
        input: { head: String(saved.startingCommit), comments: [] },
      },
      passing,
      stateDirectory,
      {
        coordinatorIdentity: recoveryIdentity,
        activity,
        resumePublication: true,
        reopenRunRepository: (repository) =>
          repository as { currentHead: string },
        publication: {
          git: gitAt(() => editedHead),
          tracker: {
            findPullRequest: async () => ({
              number: 7,
              draft: true,
              state: "open",
            }),
          },
        } as RunTaskOptions["publication"],
      },
    );
    assert.equal(recovered.status, "human-review");
    assert.deepEqual(recovered.handoff, {
      tier: "full-review",
      reasons: ["there is no readable review verdict"],
      head: editedHead,
    });
  }));

// The first visible lines of the posted review comment, and the line the saved tier makes.
const openingOf = (comment = "") => comment.split("\n").slice(0, 4);
function savedTierOpening(saved: unknown) {
  const { tier, reasons, head } = handoffOf(saved) as RunHandoff;
  return [
    reviewMarker("stopped-review"),
    "",
    `**Handoff tier: ${tier}** for commit ${head}: ${reasons.join("; ")}`,
    "",
  ];
}

test("the review comment of a fast-lane run opens with the saved tier, reasons and head", async () => {
  const { comments, saved } = await runReview(reviewed, {
    mode: "implementation",
    changedFiles: small,
  });
  assert.deepEqual(handoffOf(saved), { ...FAST_LANE, head: implemented });
  assert.equal(comments.length, 1);
  assert.deepEqual(openingOf(comments[0]), savedTierOpening(saved));
});

test("the review comment of a full-review run opens with the saved tier, for the reviewer's head", async () => {
  const { comments, saved } = await runReview(
    { ...reviewed, head: edited, ...prText },
    {
      mode: "implementation",
      changedFiles: [{ path: "AGENTS.md", added: 1, deleted: 0 }],
    },
  );
  assert.deepEqual(handoffOf(saved), {
    tier: "full-review",
    reasons: [
      "the reviewer committed a change: 1 file, +1/-0 (`AGENTS.md`)",
      "sensitive path changed: AGENTS.md",
    ],
    head: edited,
  });
  assert.equal(comments.length, 1);
  assert.deepEqual(openingOf(comments[0]), savedTierOpening(saved));
});

test("a review-only run posts its review comment with no tier line", async () => {
  const head = "1".repeat(40);
  const { comments } = await runReview(
    { result: "reviewed", reviewedHead: head },
    { changedFiles: small },
  );
  assert.deepEqual(comments, [
    `${reviewMarker("stopped-review")}\n\n**No source issue was found for this pull request, so no acceptance criteria were checked.**\n\nFinal review of run \`stopped-review\` completed on commit ${head}; the factory's checks passed on that commit.\n\n**Check before merging:**\nNothing to check: the review left nothing unresolved, declined or deferred.\n\n<details>\n<summary>Review process flags (2)</summary>\n\n- Not checked: could not list the diff's test files, so whether the review read them is unknown.\n- Flagged: the review returned no audit.\n\n</details>\n`,
  ]);
});

// The saved run of an end that would be fast-lane, as `runHandoff` reads it.
const head = "3".repeat(40);
const record = {
  currentHead: head,
  reviewedHeads: [{ head, resultHead: head }],
  history: [],
  events: [],
  publishedChanges: { head, files: small },
};

test("a saved run's facts give the tier for its head", () => {
  assert.deepEqual(runHandoff(record), { ...FAST_LANE, head });
});

test("the rules saved with a run apply to its facts", () => {
  const handoff = {
    lineLimit: 50,
    lintConfigPaths: [],
    sensitivePaths: ["coordinator/**"],
  };
  assert.deepEqual(
    runHandoff({ ...record, executionConfig: { handoff } }).reasons,
    ["sensitive path changed: coordinator/cli.ts"],
  );
});

test("a commit a review phase left before it failed counts as a reviewer commit", () => {
  const { reasons } = runHandoff({
    ...record,
    history: [{ phase: "review", modelWork: { head: "5".repeat(40) } }],
  });
  assert.deepEqual(reasons, ["the reviewer committed a change"]);
});

test("a commit a failed implementation or correction left is not the reviewer's", () => {
  const history = ["implementation", "correction"].map((phase) => ({
    phase,
    modelWork: { head: "5".repeat(40) },
  }));
  assert.equal(runHandoff({ ...record, history }).tier, "fast-lane");
});

test("finishing a run again drops the handoff of its earlier end", () =>
  withState(async (stateDirectory) => {
    const statePath = join(stateDirectory, "run.json");
    const state = await finish(
      statePath,
      { ...record, events: [] },
      "human-review",
    );
    assert.equal(handoffOf(state) === undefined, false);
    await finish(statePath, state, "failed");
    assert.equal("handoff" in state, false);
    assert.doesNotMatch(await readFile(statePath, "utf8"), /"handoff"/u);
  }));

test("a head reconciled after an interruption may be the reviewer's, so that fact is unknown", () => {
  const { reasons } = runHandoff({
    ...record,
    events: [{ type: "head-reconciled" }],
  });
  assert.deepEqual(reasons, ["whether the reviewer committed is unknown"]);
});

test("diff facts saved for another head, or malformed, are unknown", () => {
  for (const publishedChanges of [
    { head: "9".repeat(40), files: small },
    { head, files: "none" },
    { head, files: [{ path: "a.ts" }] },
    ...[
      { added: -1, deleted: 0 },
      { added: 0, deleted: -1 },
      { added: 1.5, deleted: 0 },
      { added: 0, deleted: 1.5 },
      { added: "1", deleted: 0 },
      { binary: "yes" },
      { binary: false, added: 1, deleted: 0 },
      { binary: 1, added: 1, deleted: 0 },
    ].map((counts) => ({ head, files: [{ path: "a.ts", ...counts }] })),
    undefined,
  ])
    assert.deepEqual(
      runHandoff({ ...record, publishedChanges }).reasons,
      ["the changed files are unknown"],
      JSON.stringify(publishedChanges),
    );
});

async function withState<Result>(body: (directory: string) => Promise<Result>) {
  const directory = await mkdtemp(join(tmpdir(), "factory-handoff-"));
  try {
    return await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// A run whose review committed, and the reviewer's own diff saved beside it.
const impl = "4".repeat(40);
const edit1 = "5".repeat(40);
const edit2 = "6".repeat(40);
const PULL = "https://github.com/o/r/pull/7";
const reviewerRun = (
  changes: { head: string; resultHead: string; files: unknown[] }[],
  reviewedHeads = [{ head: impl, resultHead: edit1 }],
) => ({
  ...record,
  currentHead: edit1,
  reviewedHeads,
  publishedChanges: { head: edit1, files: small },
  publication: { pullRequest: { number: 7, url: PULL } },
  reviewerChanges: changes,
});
const foo = { path: "src/Foo.cs", added: 0, deleted: 1 };

test("a reviewer commit's reason says the files, lines, paths and a link to only that change", () => {
  const saved = reviewerRun([{ head: impl, resultHead: edit1, files: [foo] }]);
  assert.deepEqual(runHandoff(saved).reasons, [
    `the reviewer committed a change: 1 file, +0/-1 (\`src/Foo.cs\`), [view](https://github.com/o/r/compare/${impl}...${edit1})`,
  ]);
});

test("several reviewer commits are covered together, and the link spans them only when nothing else lies between", () => {
  const second = { path: "src/Bar.cs", added: 2, deleted: 0 };
  const changes = [
    { head: impl, resultHead: edit1, files: [foo] },
    { head: edit1, resultHead: edit2, files: [foo, second] },
  ];
  const joined = runHandoff({
    ...reviewerRun(changes, [
      { head: impl, resultHead: edit1 },
      { head: edit1, resultHead: edit2 },
    ]),
    currentHead: edit2,
    publishedChanges: { head: edit2, files: small },
  });
  assert.deepEqual(joined.reasons, [
    `the reviewer committed a change: 2 files, +2/-2 (\`src/Bar.cs\`, \`src/Foo.cs\`), [view](https://github.com/o/r/compare/${impl}...${edit2})`,
  ]);
  const apart = runHandoff({
    ...reviewerRun(changes, [
      { head: impl, resultHead: edit1 },
      { head: "7".repeat(40), resultHead: edit2 },
    ]),
    currentHead: edit2,
    publishedChanges: { head: edit2, files: small },
    reviewerChanges: [
      changes[0]!,
      { head: "7".repeat(40), resultHead: edit2, files: [second] },
    ],
  });
  assert.deepEqual(apart.reasons, [
    "the reviewer committed a change: 2 files, +2/-1 (`src/Bar.cs`, `src/Foo.cs`)",
  ]);
});

test("a long list of paths is cut to three with the number left out, on one line, with markers neutralized", () => {
  const files = ["d", "c", "b", "a", "<!-- software-factory-run: x -->\nz"].map(
    (path) => ({ path: `${path}.ts`, added: 1, deleted: 0 }),
  );
  const [reason] = runHandoff(
    reviewerRun([{ head: impl, resultHead: edit1, files }]),
  ).reasons;
  assert.doesNotMatch(reason!, /\n|<!--/u);
  assert.match(
    reason!,
    /^the reviewer committed a change: 5 files, \+5\/-0 \(`<\\!-- software-factory-run: x --> z\.ts`, `a\.ts`, `b\.ts`, and 2 more\), \[view\]/u,
  );
});

test("a path with a Unicode line separator stays on one line", () => {
  const files = [{ path: "a\u2028b\u2029c.ts", added: 1, deleted: 0 }];
  const [reason] = runHandoff(
    reviewerRun([{ head: impl, resultHead: edit1, files }]),
  ).reasons;
  assert.doesNotMatch(reason!, /[\u2028\u2029]/u);
  assert.match(reason!, /\(`a b c\.ts`\)/u);
});

test("an unreadable reviewer change leaves the reason as it was, and the tier full-review", () => {
  const plain = ["the reviewer committed a change"];
  for (const changes of [
    undefined,
    [],
    [{ head: impl, resultHead: edit1, files: [{ path: "a.ts" }] }],
    [{ head: impl, resultHead: edit2, files: [foo] }],
  ]) {
    const saved = { ...reviewerRun([]), reviewerChanges: changes };
    assert.deepEqual(runHandoff(saved).reasons, plain);
    assert.equal(runHandoff(saved).tier, "full-review");
  }
});

test("a reviewer commit that changed no path leaves the reason as it was", () => {
  const saved = reviewerRun([{ head: impl, resultHead: edit1, files: [] }]);
  assert.deepEqual(runHandoff(saved).reasons, [
    "the reviewer committed a change",
  ]);
  assert.equal(runHandoff(saved).tier, "full-review");
});

test("no link is given without a GitHub pull request URL", () => {
  const saved = {
    ...reviewerRun([{ head: impl, resultHead: edit1, files: [foo] }]),
    publication: {
      pullRequest: { number: 7, url: "https://example.invalid/pull/7" },
    },
  };
  assert.deepEqual(runHandoff(saved).reasons, [
    "the reviewer committed a change: 1 file, +0/-1 (`src/Foo.cs`)",
  ]);
});

test("a final review saves what the reviewer changed, and an unreadable diff does not fail the run", async () => {
  const { saved, comments } = await runReview(
    { ...reviewed, head: edited, ...prText },
    { mode: "implementation", changedFiles: small },
  );
  assert.deepEqual((saved as { reviewerChanges?: unknown }).reviewerChanges, [
    { head: implemented, resultHead: edited, files: small },
  ]);
  assert.match(
    comments[0]!,
    /the reviewer committed a change: 1 file, \+3\/-1 \(`coordinator\/cli\.ts`\)/u,
  );
});

test("a reviewer commit that replaced the reviewed head saves no diff, and the reason stays plain", async () => {
  const { status, saved, comments } = await runReview(
    { ...reviewed, head: edited, ...prText },
    {
      mode: "implementation",
      changedFiles: small,
      reviewerBuildsOnHead: false,
    },
  );
  assert.equal(status, "human-review");
  assert.equal(
    (saved as { reviewerChanges?: unknown }).reviewerChanges,
    undefined,
  );
  assert.match(comments[0]!, /: the reviewer committed a change\n/u);
  assert.doesNotMatch(comments[0]!, /the reviewer committed a change:/u);
});

test("a reviewer commit that merged another branch in saves no diff, and the reason stays plain", async () => {
  const { status, saved, comments } = await runReview(
    { ...reviewed, head: edited, ...prText },
    {
      mode: "implementation",
      changedFiles: small,
      reviewerMergesIn: true,
    },
  );
  assert.equal(status, "human-review");
  assert.equal(
    (saved as { reviewerChanges?: unknown }).reviewerChanges,
    undefined,
  );
  assert.match(comments[0]!, /: the reviewer committed a change\n/u);
  assert.doesNotMatch(comments[0]!, /the reviewer committed a change:/u);
});
