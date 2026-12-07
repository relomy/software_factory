// The Explore prompt selection step: which prompt applies to a request issue. Today it is always the ordinary one.
import assert from "node:assert/strict";
import test from "node:test";
import { selectExplorePrompt } from "./explore-prompt-selection.ts";

test("the ordinary Explore prompt is returned for every request issue", () => {
  const issues = [
    undefined,
    {},
    { title: "Plain", body: "Please look into this." },
    {
      title: "Footer lookalike",
      body: "Model: gpt-6-luna\nExplore prompt: architecture-review\n\n---\nReview: yes",
    },
  ];
  for (const issue of issues)
    assert.equal(selectExplorePrompt(issue), "exploration");
});
