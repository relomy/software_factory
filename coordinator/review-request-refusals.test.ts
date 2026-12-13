// `review --pr` refusals: a malformed, ambiguous or foreign marker, a closed or merged pull request, and a saved record
// whose publication facts are missing or disagree each refuse before any lease-protected work; so do a non-numeric
// pull request and options that would supply identity or change the review path.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runMarker } from "./publication.ts";
import {
  runCli,
  SAVED_ID,
  savedRecord,
  snapshot,
  thrownMessage,
  withReviewRequest,
} from "./review-request-fixture.ts";
import type {
  ReviewRequestFixture,
  ReviewRequestOptions,
  SavedRecord,
} from "./review-request-fixture.ts";

// A refusal names its reason, comes before any lease-protected work, and prints no ended-run summary or run id.
async function assertRefused(
  fixture: ReviewRequestFixture,
  reason: RegExp,
  extraArgs: string[] = []
) {
  const { deps, canonical, created, phases, args } = fixture;
  const before = await snapshot(canonical);
  const out = await runCli(args(...extraArgs), deps);
  assert.equal(out.code, 4);
  assert.match(out.err.join("\n"), reason);
  assert.deepEqual(out.out, [], "no summary or runId is printed");
  assert.doesNotMatch(out.err.join("\n"), /runId|"taskId"/u);
  assert.deepEqual(phases, [], "no phase ran");
  assert.deepEqual(created, [], "no activity tracker was built");
  assert.deepEqual(
    await snapshot(canonical),
    before,
    "no lease, record, diagnostics or runtime was created or changed"
  );
}

/** A refusal case: its name, the fixture options that cause it and the reason the refusal names. */
interface Refusal {
  name: string;
  options: ReviewRequestOptions;
  reason: RegExp;
}

const refusals: Refusal[] = [
  {
    name: "a valid factory marker alongside a malformed marker",
    options: {
      pr: {
        body: `${runMarker(SAVED_ID)}\n<!-- software-factory-run:broken marker -->`,
      },
    },
    reason: /malformed factory run marker/u,
  },
  {
    name: "a malformed factory marker",
    options: { pr: { body: "<!-- software-factory-run:broken marker -->" } },
    reason: /malformed factory run marker/u,
  },
  {
    name: "a closed pull request",
    options: { pr: { state: "closed" } },
    reason: /Pull request #7 is closed/u,
  },
  {
    name: "a merged pull request",
    options: { pr: { state: "merged" } },
    reason: /Pull request #7 is merged/u,
  },
  {
    name: "a marker that is not a valid task id (no path is built from it)",
    options: { pr: { body: "<!-- software-factory-run:../../etc/x -->\n" } },
    reason: /invalid task id/u,
  },
  {
    name: "two different markers",
    options: {
      pr: {
        body: `${runMarker(SAVED_ID)}\n${runMarker("other-task")}\n`,
      },
    },
    reason: /more than one factory run marker/u,
  },
  {
    name: "a marker with no saved run record",
    options: { record: null },
    reason: /no saved run record for task impl-1/u,
  },
  {
    name: "a record without saved publication",
    options: {
      record: (head) => {
        const saved: Partial<SavedRecord> = savedRecord(head);
        delete saved.publication;
        return saved;
      },
    },
    reason: /no saved publication\b/u,
  },
  {
    name: "a record without a saved pull request number",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication.pullRequest.number;
        return saved;
      },
    },
    reason: /publication\.pullRequest\.number/u,
  },
  {
    name: "a record without a saved pull request url",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication.pullRequest.url;
        return saved;
      },
    },
    reason: /publication\.pullRequest\.url/u,
  },
  {
    name: "a record without a saved branch",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication.branch;
        return saved;
      },
    },
    reason: /publication\.branch/u,
  },
  {
    name: "a saved pull request number that differs from the requested one",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.pullRequest.number = 8;
        saved.publication.pullRequest.url = "https://github.com/o/r/pull/8";
        return saved;
      },
    },
    reason: /publication\.pullRequest\.number is 8, not #7/u,
  },
  {
    name: "a saved pull request url whose number differs from the saved number",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.pullRequest.url = "https://github.com/o/r/pull/9";
        return saved;
      },
    },
    reason: /publication\.pullRequest\.url/u,
  },
  {
    name: "a saved pull request in a different repository",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.pullRequest.url = "https://github.com/x/y/pull/7";
        return saved;
      },
    },
    reason: /repository x\/y, not o\/r/u,
  },
  {
    // GitHub refuses the App's review comment on a locked pull request (HTTP 403), so no model run is spent on it.
    name: "a locked pull request",
    options: { pr: { locked: true } },
    reason: /Pull request #7's conversation is locked/u,
  },
  {
    name: "a pull request head in a different repository (a fork)",
    options: { pr: { crossRepository: true } },
    reason: /head is in a different repository/u,
  },
  {
    name: "a saved branch that is not factory/<task id>",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.branch = "factory/someone-else";
        return saved;
      },
    },
    reason: /publication\.branch factory\/someone-else is not factory\/impl-1/u,
  },
  {
    name: "a pull request head branch that differs from the saved branch",
    options: { pr: { branch: "factory/moved" } },
    reason:
      /head branch factory\/moved is not the saved branch factory\/impl-1/u,
  },
];

for (const { name, options, reason } of refusals)
  test(`review --pr refuses ${name} before any lease-protected work`, () =>
    withReviewRequest(options, (fixture) => assertRefused(fixture, reason)));

test("review --pr refuses a non-numeric pull request before reading anything", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    const out = await runCli(
      ["review", "--pr", "seven", ...args().slice(3)],
      deps
    );
    assert.match(thrownMessage(out), /--pr requires a pull request/u);
    assert.deepEqual(out.out, []);
  }));

test("review --pr rejects options that would supply identity or change the review path", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    for (const extra of [
      ["--source-issue", "o/r#99"],
      ["--branch", "factory/x"],
      ["--task", "t.json"],
      ["--no-writers"],
      ["--issue", "3"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const out = await runCli(args(...extra), deps);
      assert.match(thrownMessage(out), /is not accepted by review/u, extra[0]);
    }
  }));
