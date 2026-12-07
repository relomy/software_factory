// The architecture-review request the candidate filing tests drive: the footer that selects the review prompt, a
// review result with two candidates, and the Explore fixture over both. Not a test file.
import type { TestContext } from "node:test";
import { exploreFixture } from "./explore-fixtures.ts";
import { report } from "./fixtures/explore.mjs";

export const REVIEW_FOOTER =
  "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`";

export const CANDIDATE = {
  title: "Deepen config loading",
  problemAndEvidence: "Three callers repeat the defaults (`src/config.ts`).",
  options: [
    { option: "Merge the loaders", tradeOffs: "One larger module" },
    { option: "Move defaults into the schema", tradeOffs: "A schema change" },
  ],
  openQuestions: "Who owns the environment overrides?",
};
export const SECOND = { ...CANDIDATE, title: "Give the parser one seam" };
export const REVIEW = {
  ...report,
  candidates: [CANDIDATE, SECOND],
  areasExamined: ["Parser"],
};

// The Explore fixture over an issue with the given body, whose model returns `result`.
export async function requestFixture(
  t: TestContext,
  body: string,
  result: Record<string, unknown>
) {
  const f = await exploreFixture(t);
  const getIssue = f.github.getIssue;
  f.github.getIssue = async () => ({
    ...((await getIssue(9)) as object),
    body,
  });
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return structuredClone(result);
    },
  });
  return f;
}
