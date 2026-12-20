// The pull request the review phase's prompt shows, through `makePhaseExecution`: what the review runner is given and the
// prompt built from it. In the implement flow the draft pull request carries no text, so the run's own is rendered.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makePhaseExecution } from "./phase-execution.ts";
import { buildPhasePrompt, task } from "./prompts-fixture.ts";
import { prReviewFollowUp } from "./prompts.ts";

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

// The check turn shows the description under this heading, with the review's own title and body filled in.
const framed = async (prompt: Awaited<ReturnType<typeof buildPhasePrompt>>) =>
  await prReviewFollowUp("implement-review-check", { values: prompt.followUp });

test("the implement flow's check prompt shows the implementation's title and body, framed as the author's claims", async () => {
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
  assert.equal(prompt.arguments.currentPrTitle, undefined);
  assert.equal(prompt.followUp?.currentPrTitle, "feat: implemented");
  const body = String(prompt.followUp?.currentPrBody);
  assert.match(body, /What the implementation wrote/u);
  assert.match(body, /Closes #9\nStarting commit: a+\nHead: b+/u);
  const check = await framed(prompt);
  assert.match(check, /## PR description \(the author's claims, not facts\)/u);
  assert.match(check, /feat: implemented\n\n## Summary/u);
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
  assert.equal(prompt.followUp?.currentPrTitle, "read title");
  assert.equal(prompt.followUp?.currentPrBody, "read body");
  assert.match(await framed(prompt), /read title\n\nread body/u);
});

test("a publication with no commit still reviews, and the run records why the body is empty", async () => {
  const state = runState({
    prTitle: "feat: implemented",
    prBody: "written",
    publication: { pullRequest: { number: 7, url: "u", draft: true } },
  });
  const { prompt } = await reviewPhase(state);
  assert.equal(prompt.followUp?.currentPrBody, "");
  const event = state.events.find(
    ({ type }) => type === "review-pull-request-text-unavailable",
  );
  assert.deepEqual(event?.missing, ["publication.commit"]);
});
