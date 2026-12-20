// A review that still owes screenshots: the Correction turn and the unmet visual evidence note, through whole
// coordinator runs.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { withDashboard } from "./browser-run-fixtures.ts";

const HEADER = "src/components/Header.tsx";
const TOUCHES_UI = { changes: { add: [HEADER, "src/lib/format.ts"] } };
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("pixels"),
]);

const save = (guidance: string, name: string, content: Buffer | string = PNG) =>
  writeFile(join(/`([^`]*\/screenshots)`/u.exec(guidance)![1]!, name), content);

// What the review's first turn wrote: the list of the issue's points, shown in the comment's details.
const LIST = /1\. The points the issue asks for\./u;
const reviewed = { result: "reviewed", summary: "Looked." };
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
        return reviewed;
      },
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    const comment = run.comments.at(-1)!;
    assert.match(comment, /!\[header\.png\]/u);
    assert.doesNotMatch(comment, /Unmet visual evidence/u);
  }));

test("a review still without screenshots ends `human-review`, with the unmet note above the review's text", () =>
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
    assert.match(comment, LIST);
    assert.ok(comment.indexOf("Unmet visual evidence") < comment.search(LIST));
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

// The screenshot follow-up's reply is never read, so a follow-up that fails costs the review nothing.
const SPENT_UNUSABLE =
  /A Correction turn was spent on them, and its reply was unusable/u;

test("a follow-up turn for screenshots that fails keeps the review and ends `human-review` with the note", () =>
  withDashboard(async (dashboard) => {
    const run = await dashboard.implement({
      ...TOUCHES_UI,
      resume: async () => {
        throw new Error("the model failed");
      },
    });

    assert.equal(run.state.status, "human-review", run.state.error);
    assert.equal(run.resumePrompts.length, 1);
    const comment = run.comments.at(-1)!;
    assert.match(comment, NOTE_ON_TOP);
    assert.match(comment, SPENT_UNUSABLE);
    assert.match(comment, LIST);
  }));
