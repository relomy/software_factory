// The pull request the review phase's prompt shows, through `makePhaseExecution`: what the review runner is given and the
// prompt built from it. In the implement flow the draft pull request carries no text, so the run's own is rendered.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makePhaseExecution } from "./phase-execution.ts";
import { buildPhasePrompt, task } from "./prompts-fixture.ts";

const starting = "a".repeat(40);
const published = "b".repeat(40);
const stop = new Error("runner reached");

function runState(overrides: Record<string, unknown>) {
  return {
    taskId: task.id,
    status: "running",
    currentHead: published,
    startingCommit: starting,
    correctionCycles: 0,
    history: [],
    checkAttempts: [],
    events: [] as { type: string; missing?: string[] }[],
    reviewedHeads: [],
    ...overrides,
  };
}

// Runs the review phase against `state` and returns what the review runner was handed, with the prompt built from it.
async function reviewPhase(state: ReturnType<typeof runState>) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-review-pr-"));
  try {
    let given: Record<string, unknown> = {};
    const { phase } = makePhaseExecution({
      state: state as never,
      statePath: join(stateDirectory, "state.json"),
      stateDirectory,
      task,
      options: {},
      phaseRunner: {
        run: async (_name: string, context: Record<string, unknown>) => {
          given = context;
          throw stop;
        },
      },
      publication: { closes: "#9" },
      acceptOnce: () => undefined,
      observe: () => {},
      observationIdentity: () => ({}),
      phaseObservation: () => undefined,
    });
    await assert.rejects(phase("review"), stop);
    return {
      given,
      prompt: await buildPhasePrompt("review", task, given, []),
    };
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const framing = [
  /unverified claims, not evidence/u,
  /check each factual claim in them against the diff, the tests and the check results/u,
  /Flag any claim you cannot confirm, or that contradicts the code \(names, files, test counts, behaviour\), as a finding/u,
  /Summary sketch is a claim too: check that every call, file, state or step it shows matches the diff/u,
];

test("the implement flow's review prompt shows the implementation's title and body, framed as unverified claims", async () => {
  const { prompt } = await reviewPhase(
    runState({
      prTitle: "feat: implemented",
      prBody: "## Summary\n\nWhat the implementation wrote",
      publication: {
        commit: published,
        pullRequest: { number: 7, url: "u", draft: true },
      },
    }),
  );
  assert.equal(prompt.arguments.currentPrTitle, "feat: implemented");
  const body = String(prompt.arguments.currentPrBody);
  assert.match(body, /What the implementation wrote/u);
  assert.match(body, /Closes #9\nStarting commit: a+\nHead: b+/u);
  for (const claim of framing) assert.match(prompt.template, claim);
  assert.doesNotMatch(prompt.template, /For `--review-pr`, the prompt shows/u);
});

test("the review prompt checks repository-wide criteria, body claims and stale names in docs against the whole repository", async () => {
  const { prompt } = await reviewPhase(
    runState({
      prTitle: "t",
      prBody: "b",
      publication: {
        commit: published,
        pullRequest: { number: 7, url: "u", draft: true },
      },
    }),
  );
  for (const instruction of [
    /criteria that make a claim about the whole repository \(uniqueness, "only", "every", "no other"\)/u,
    /search the whole repository at the head under review, not just the diff, and cite the search and its result as the evidence/u,
    /Flag any claim you cannot confirm, or that contradicts the code \(names, files, test counts, behaviour\), as a finding, and fix a wrong claim in the body or the code/u,
    /cite the whole-repository search and its result in that criterion's `evidence` entry under `details` Spec/u,
    /Record each pull request body claim you checked, and its result, under `details` Spec/u,
    /docs and comments the diff touches, and any that name a symbol the diff renames or removes, for stale names\. A whole-repository search for the old name counts as evidence/u,
  ])
    assert.match(prompt.template, instruction);
});

test("a read pull request body (--review-pr) reaches the review prompt unchanged, with the same framing", async () => {
  const read = { number: 7, title: "read title", body: "read body" };
  const { given, prompt } = await reviewPhase(
    runState({
      prTitle: "x",
      prBody: "y",
      publication: { commit: published, pullRequest: read },
    }),
  );
  assert.equal(given.pullRequest, read);
  assert.equal(prompt.arguments.currentPrTitle, "read title");
  assert.equal(prompt.arguments.currentPrBody, "read body");
  for (const claim of framing) assert.match(prompt.template, claim);
});

test("a publication with no commit still reviews, and the run records why the body is empty", async () => {
  const state = runState({
    prTitle: "feat: implemented",
    prBody: "written",
    publication: { pullRequest: { number: 7, url: "u", draft: true } },
  });
  const { prompt } = await reviewPhase(state);
  assert.equal(prompt.arguments.currentPrBody, "");
  const event = state.events.find(
    ({ type }) => type === "review-pull-request-text-unavailable",
  );
  assert.deepEqual(event?.missing, ["publication.commit"]);
});
