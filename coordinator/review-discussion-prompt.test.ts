// The review prompts show the issue's own body once, as the request, and its comments in the discussion.
import assert from "node:assert/strict";
import test from "node:test";
import { createGhWriters } from "./gh.ts";
import { fakeGh } from "./gh-fake.ts";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";

const BODY = "the issue body, written once";
const owner = { author_association: "OWNER" };

// The prompt as the model sees it: Sandcastle substitutes each `{{name}}` once.
async function rendered(prReview: boolean, discussion: unknown[]) {
  const built = await buildPhasePrompt(
    "review",
    { ...task, request: BODY, input: { ...task.input, comments: [] } },
    { ...context, prReview, discussion },
    [],
  );
  return built.template.replace(/\{\{\s*(\w+)\s*\}\}/gu, (_all, name: string) =>
    String(built.arguments[name] ?? ""),
  );
}

async function discussionOf(comments: boolean) {
  const gh = fakeGh({
    "repos/o/r/issues/7/comments": [
      comments ? [{ body: "issue comment", ...owner }] : [],
    ],
    "repos/o/r/issues/7": { body: BODY, ...owner },
    "repos/o/r/issues/12/comments": [
      comments ? [{ body: "pull request comment", ...owner }] : [],
    ],
    "repos/o/r/pulls/12/comments": [[]],
    "repos/o/r/pulls/12/reviews": [[]],
  });
  const writers = await createGhWriters({
    repo: "o/r",
    issue: 12,
    repositoryPath: ".",
    session: fakeWriterSession({ mode: "gh-fallback", gh }),
  });
  return writers.discussionReader({
    sourceIssue: { repo: "o/r", issue: 7 },
    pullRequest: { number: 12 },
  });
}

for (const prReview of [true, false]) {
  const name = prReview ? "pr-review.md" : "review.md";
  test(`${name}: the issue body is in the prompt once, with both comments`, async () => {
    const prompt = await rendered(prReview, await discussionOf(true));
    assert.equal(prompt.split(BODY).length - 1, 1);
    assert.match(prompt, /issue #7 comment \(unknown\): issue comment/u);
    assert.match(
      prompt,
      /pull request #12 comment \(unknown\): pull request comment/u,
    );
  });

  test(`${name}: with no comment the discussion holds no copy of the issue body`, async () => {
    const prompt = await rendered(prReview, await discussionOf(false));
    assert.equal(prompt.split(BODY).length - 1, 1);
    assert.match(prompt, /No further discussion recorded\./u);
  });
}
