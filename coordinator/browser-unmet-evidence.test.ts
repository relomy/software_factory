// A review that still owes screenshots: the Correction turn and the unmet visual evidence note, through whole
// coordinator runs.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { withDashboard } from "./browser-run-fixtures.ts";
import type { FactoryResult } from "./browser-review-fixtures.ts";
import { reviewPrTextFields } from "./pull-request-text-fixtures.ts";

const HEADER = "src/components/Header.tsx";
const TOUCHES_UI = { changes: { add: [HEADER, "src/lib/format.ts"] } };
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("pixels"),
]);

const save = (guidance: string, name: string, content: Buffer | string = PNG) =>
  writeFile(join(/`([^`]*\/screenshots)`/u.exec(guidance)![1]!, name), content);

const SUMMARY =
  "No code changes.\n\n**Check before merging**\n\n- Nobody has seen the header.";
const AUDIT = {
  commandsRun: [],
  red: [],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun: [],
};
const reviewed = { result: "reviewed", summary: SUMMARY, audit: AUDIT };
// The note sits between the hidden marker and everything else in the comment.
const NOTE_ON_TOP =
  /^<!-- software-factory-review:\S+ -->\n\n\*\*Unmet visual evidence\.\*\* [^\n]*\n\n/u;

test("a reviewed result with no screenshots on a matched diff is sent back once, naming the matched paths", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement(TOUCHES_UI);

    assert.equal(run.resumePrompts.length, 1);
    const [prompt] = run.resumePrompts;
    assert.match(prompt!, /Screenshots are required/u);
    assert.match(prompt!, /^- `src\/components\/Header\.tsx`$/mu);
    assert.doesNotMatch(prompt!, /format\.ts/u);
    assert.match(prompt!, /`\/[^`]*\/browser-review-[^`]*\/screenshots`/u);
  }));

test("screenshots taken in the Correction turn end the run as a normal review", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      resume: async ({ guidance }) => {
        await save(guidance, "header.png");
        return { result: "reviewed", summary: "Looked at header.png." };
      },
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    const comment = run.comments.at(-1)!;
    assert.match(comment, /Looked at header\.png\./u);
    assert.match(comment, /!\[header\.png\]/u);
    assert.doesNotMatch(comment, /Unmet visual evidence/u);
  }));

test("a review still without screenshots ends `human-review`, with the unmet note above the unchanged review summary", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: async () => reviewed,
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.resumePrompts.length, 1);
    const comment = run.comments.at(-1)!;
    assert.match(comment, NOTE_ON_TOP);
    assert.match(comment, /`src\/components\/Header\.tsx`/u);
    assert.match(comment, /A Correction turn was spent on them/u);
    assert.ok(comment.includes(`\n${SUMMARY}\n`), comment);
    assert.ok(
      comment.indexOf("Unmet visual evidence") < comment.indexOf(SUMMARY),
    );
  }));

test("files retention would drop do not satisfy the requirement", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: async ({ guidance }) => {
        await save(guidance, "not-an-image.png", "text");
        await save(guidance, "notes.txt");
        await save(guidance, "has space.png");
        return reviewed;
      },
    });

    assert.equal(run.resumePrompts.length, 1);
    assert.match(run.comments.at(-1)!, NOTE_ON_TOP);
    assert.deepEqual(run.screenshots, []);
  }));

// A pull request review (ADR 0019) is prose, so the screenshot follow-up comes before the list of findings.
test("a review-only run without screenshots gets the follow-up turn before the list, and the note", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.reviewPullRequest({
      ...TOUCHES_UI,
      resume: async () => ({ result: "reviewed", findings: [] }),
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.resumePrompts.length, 2);
    assert.match(run.resumePrompts[1]!, /List the findings you already wrote/);
    assert.match(run.comments.at(-1)!, NOTE_ON_TOP);
  }));

test("explaining why the browser was not used does not waive the requirement", () =>
  withDashboard(async (dashboard) => {
    const summary = "I did not launch the browser: the change is trivial.";
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: async () => ({ result: "reviewed", summary }),
    });

    assert.equal(run.resumePrompts.length, 1);
    assert.match(run.comments.at(-1)!, NOTE_ON_TOP);
  }));

// A `blocked` or `question` result goes to a human as it is: nothing is sent back, and no note is recorded.
const NO_LAUNCH = () => ({
  exitCode: 1,
  stdout: "",
  stderr: "Error: no launch",
});
for (const stop of [
  { result: "blocked", blocker: "The fixture server does not start." },
  { result: "question", questions: ["Which header is meant?"] },
])
  for (const [browser, startup] of [
    ["a ready browser", undefined],
    ["a browser that could not start", NO_LAUNCH],
  ] as const)
    test(`a \`${stop.result}\` result with ${browser} is not sent back and records no unmet note`, () =>
      withDashboard(async (dashboard) => {
        const run = await dashboard.implement({
          ...TOUCHES_UI,
          startup,
          review: async () => stop,
        });

        assert.equal(run.state.status, "needs-human", run.state.error);
        assert.deepEqual(run.resumePrompts, []);
        assert.equal(run.state.unmetVisualEvidenceNote, undefined);
        const evidence = await run.browserEvidence();
        assert.equal(evidence.length, 1);
        assert.equal(evidence[0]!.unmetNote, undefined);
      }));

test("a diff with no match is accepted without screenshots", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      changes: { add: ["src/lib/format.ts"] },
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.deepEqual(run.resumePrompts, []);
    assert.doesNotMatch(run.comments.at(-1)!, /Unmet visual evidence/u);
  }));

test("screenshots of a diff with no match are still retained and published", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      changes: { add: ["src/lib/format.ts"] },
      review: async ({ guidance }) => {
        await save(guidance, "extra.png");
        return reviewed;
      },
    });

    assert.deepEqual(run.resumePrompts, []);
    assert.deepEqual(
      run.screenshots.flatMap(({ files }) => files.map(({ name }) => name)),
      ["extra.png"],
    );
  }));

// A reviewer commit with no pull request text takes the phase's one turn; the screenshot check never gets it.
const committing =
  (fields: Partial<FactoryResult>) =>
  async ({ worktree }: { worktree: string }) => {
    git(worktree, "commit", "-q", "--allow-empty", "-m", "fix: reviewer");
    return { ...reviewed, ...fields };
  };

test("a pull request text problem takes the Correction turn first, and the run still ends with the unmet note", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: committing({}),
      resume: async () => ({ ...reviewed, ...reviewPrTextFields }),
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.resumePrompts.length, 1);
    assert.match(run.resumePrompts[0]!, /pull request text/u);
    const comment = run.comments.at(-1)!;
    assert.match(comment, NOTE_ON_TOP);
    assert.match(comment, /No Correction turn was spent on them/u);
  }));

test("an invalid result takes the Correction turn first, and the run still ends with the unmet note", () =>
  withDashboard(async (dashboard) => {
    const invalid = { result: "nonsense" };
    let turns = 0;
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: async () => invalid,
      // Still invalid after the Continuation, so the Correction turn is the second resumed turn.
      resume: async () => ((turns += 1) === 1 ? invalid : reviewed),
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.resumePrompts.length, 2);
    assert.ok(
      run.resumePrompts.every((prompt) => !/Screenshots/u.test(prompt)),
    );
    assert.match(run.comments.at(-1)!, /No Correction turn was spent on them/u);
  }));

test("a matched diff whose browser could not start gets the unmet note and no Correction turn", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: async () => reviewed,
      startup: () => ({ exitCode: 1, stdout: "", stderr: "Error: no launch" }),
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.deepEqual(run.resumePrompts, []);
    const comment = run.comments.at(-1)!;
    assert.match(comment, NOTE_ON_TOP);
    assert.match(comment, /No Correction turn was spent on them/u);
  }));

// The Correction turn's reply replaces the first result only when it can be used.
const SPENT_UNUSABLE =
  /A Correction turn was spent on them, and its reply was unusable/u;

test("an unusable reply in the Correction turn keeps the first review and ends `human-review` with the note", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: async () => reviewed,
      resume: async () => ({ result: "nonsense" }),
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.resumePrompts.length, 1);
    const comment = run.comments.at(-1)!;
    assert.match(comment, NOTE_ON_TOP);
    assert.match(comment, SPENT_UNUSABLE);
    assert.ok(comment.includes(`\n${SUMMARY}\n`), comment);
  }));

test("a Correction turn that drops the pull request text after a reviewer commit keeps the first review", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      review: committing(reviewPrTextFields),
      resume: async () => ({ result: "reviewed", summary: "Dropped." }),
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    const comment = run.comments.at(-1)!;
    assert.match(comment, NOTE_ON_TOP);
    assert.match(comment, SPENT_UNUSABLE);
    assert.ok(comment.includes(`\n${SUMMARY}\n`), comment);
    assert.doesNotMatch(comment, /Dropped\./u);
  }));
