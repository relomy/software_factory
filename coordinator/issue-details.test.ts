import assert from "node:assert/strict";
import test from "node:test";
import { buildPhasePrompt } from "./prompts.ts";

// The fixture mirrors GitHub's documented "Get an issue" response (https://docs.github.com/en/rest/issues/issues#get-an-issue).
// `summarizeIssue` (issue-details.ts) is tested here through the prompt it feeds.
const BODY = "Unique body sentence zq91.";
const issue = {
  number: 441,
  title: "Question",
  state: "open",
  body: BODY,
  html_url: "https://github.com/o/r/issues/441",
  url: "https://api.github.com/repos/o/r/issues/441",
  labels_url: "https://api.github.com/repos/o/r/issues/441/labels{/name}",
  node_id: "I_abc",
  labels: [{ id: 1, node_id: "L_1", url: "https://x/l", name: "bug" }],
  user: {
    login: "owner",
    node_id: "U_1",
    avatar_url: "https://avatars/u",
    gravatar_id: "",
    url: "https://api.github.com/users/owner",
  },
  author_association: "OWNER",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  reactions: { total_count: 0, url: "https://x/r" },
  comments: 0,
};

for (const prompt of ["exploration", "architecture-review"] as const) {
  test(`the ${prompt} prompt shows the issue body once and no API noise`, async () => {
    const footer =
      prompt === "architecture-review"
        ? "\n\nFiled by factory_ops job `x` · Explore prompt: `architecture-review`"
        : "";
    const withBody = { ...issue, body: BODY + footer };
    const built = await buildPhasePrompt(
      "exploration",
      {
        id: "t",
        title: "Question",
        request: withBody.body,
        input: { head: "a".repeat(40), issue: withBody, comments: [] },
      },
      { currentHead: "a".repeat(40) },
      [],
    );
    assert.equal(built.architectureReview, prompt === "architecture-review");
    const details = built.arguments.issueDetails!;
    const rendered = `${details}\n${built.arguments.request}`;
    assert.equal(rendered.split(BODY).length - 1, 1);
    assert.deepEqual(JSON.parse(details), {
      number: 441,
      title: "Question",
      state: "open",
      labels: ["bug"],
      author: { login: "owner", association: "OWNER" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-02T00:00:00Z",
      html_url: "https://github.com/o/r/issues/441",
    });
    assert.doesNotMatch(
      details,
      /labels_url|node_id|avatar|gravatar|reactions/u,
    );
  });
}
