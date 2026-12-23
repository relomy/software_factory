// The architecture-review request the candidate filing and review closing tests drive: the footer that selects the
// review prompt, a review result with two candidates, the Explore fixture over both, and how its runs are cut short and
// retried. Not a test file.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { main } from "./cli.ts";
import { listLeases } from "./lease.ts";
import {
  exploreFixture,
  type ExploreFixture,
  type FiledIssue,
} from "./explore-fixtures.ts";
import { publishArgs } from "./explore-publish-fixtures.ts";
import { report } from "./fixtures/explore.ts";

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
  result: Record<string, unknown>,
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

export const retry = async (f: ExploreFixture) =>
  main(publishArgs(f, await f.saved()), f.dependencies);

// Makes the filing of the second candidate fail until the returned function restores it.
export function refuseSecond(f: ExploreFixture) {
  const createIssue = f.github.createIssue;
  f.github.createIssue = async (issue: FiledIssue) => {
    if (issue.title === SECOND.title) throw new Error("HTTP status 502");
    return createIssue(issue);
  };
  return () => {
    f.github.createIssue = createIssue;
  };
}

// Runs a review whose overall deadline expires while GitHub never answers `stuck`, then lets the operator confirm
// that the processes stopped, which a publication retry requires.
export async function expiredWhile(
  t: TestContext,
  stuck: (f: ExploreFixture, entered: () => void) => void,
  result: Record<string, unknown> = REVIEW,
) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await requestFixture(t, REVIEW_FOOTER, result);
  let entered: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { createComment, createIssue, closeIssue } = f.github;
  stuck(f, () => entered());
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  t.mock.timers.reset();
  Object.assign(f.github, { createComment, createIssue, closeIssue });
  const { runId } = await f.saved();
  const path = join(f.args[2]!, "state", `${runId}.json`);
  const record = JSON.parse(await readFile(path, "utf8")) as object;
  await writeFile(path, JSON.stringify({ ...record, cleanupError: undefined }));
  await Promise.all(
    (await listLeases(join(f.args[2]!, "state"))).map(async ({ path: lease }) =>
      rm(lease, { recursive: true }),
    ),
  );
  return f;
}
