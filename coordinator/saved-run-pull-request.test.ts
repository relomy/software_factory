// The pull request a saved run records is checked where the run is loaded: its number is required, its title and body
// are strings when present, and every record a writer produces still loads with its fields intact.
import assert from "node:assert/strict";
import test from "node:test";
import { parseSavedRun } from "./saved-run-validation.ts";

const H = "a".repeat(40);
const base = {
  taskId: "t",
  status: "running",
  currentHead: H,
  startingCommit: H,
  correctionCycles: 0,
  history: [],
  checkAttempts: [],
  events: [],
  reviewedHeads: [],
};
const load = (patch: Record<string, unknown>) =>
  parseSavedRun({ ...base, ...patch }, { taskId: "t", origin: "loaded" });

const drafted = {
  number: 7,
  url: "https://example.invalid/pull/7",
  draft: true,
};
const found = { ...drafted, draft: false, state: "OPEN", superseded: [] };
const recovered = {
  ...found,
  head: "branch",
  baseBranch: "main",
  crossRepository: false,
};
const reviewed = { ...drafted, title: "A title", body: "A body" };

const loads: [string, Record<string, unknown>][] = [
  ["no publication", {}],
  [
    "publication without a pull request",
    { publication: { branch: "b", commit: H } },
  ],
  [
    "publication with a null pull request",
    { publication: { pullRequest: null } },
  ],
  [
    "a drafted pull request without title or body",
    { publication: { pullRequest: drafted } },
  ],
  ["a found pull request", { publication: { pullRequest: found } }],
  ["a recovered pull request", { publication: { pullRequest: recovered } }],
  [
    "a reviewed pull request with title and body",
    { publication: { pullRequest: reviewed } },
  ],
  [
    "a pull request numbered 0",
    { publication: { pullRequest: { number: 0 } } },
  ],
];
for (const [name, patch] of loads) {
  test(`a saved run with ${name} loads with its fields intact`, () => {
    const run = load(patch);
    assert.deepEqual(run.publication, patch.publication);
    assert.equal(run.prTitle, undefined);
    assert.equal(run.prBody, undefined);
  });
}

const refused: [unknown, string][] = [
  ["7", "publication.pullRequest must be an object"],
  [[drafted], "publication.pullRequest must be an object"],
  [
    { url: "u" },
    "publication.pullRequest.number must be a non-negative integer",
  ],
  [
    { number: "7" },
    "publication.pullRequest.number must be a non-negative integer",
  ],
  [
    { number: -1 },
    "publication.pullRequest.number must be a non-negative integer",
  ],
  [
    { number: 1.5 },
    "publication.pullRequest.number must be a non-negative integer",
  ],
  [{ number: 7, title: 4 }, "publication.pullRequest.title must be a string"],
  [{ number: 7, body: null }, "publication.pullRequest.body must be a string"],
];
for (const [pullRequest, problem] of refused) {
  test(`a pull request ${JSON.stringify(pullRequest)} is refused on load`, () => {
    assert.throws(
      () => load({ publication: { pullRequest } }),
      (error: Error) => error.message.includes(problem),
    );
  });
}
