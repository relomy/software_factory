import type { TestContext } from "node:test";
import { join } from "node:path";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { ActiveWriterIdentity } from "./writer-session.ts";
import { exploreFixture as untypedExploreFixture } from "./fixtures/explore.mjs";

interface FixtureComment {
  id?: number;
  body?: string;
}

interface SavedExploreRun {
  runId: string;
  report: string;
  writerIdentity: ActiveWriterIdentity;
  executionConfig?: unknown;
  linkedContext?: unknown;
  cleanupError: string;
  terminationReason: string;
  investigationOutcome: string | null;
  publication: {
    status: string;
    attempts: number;
    error: string;
    comment: { id: number };
  };
}

interface ExploreFixture {
  args: string[];
  dependencies: MainDependencies;
  github: {
    identity: ActiveWriterIdentity;
    getIssue: () => Promise<{
      number: number;
      title: string;
      body: string | null;
      pull_request?: object;
    }>;
    listComments: () => Promise<FixtureComment[]>;
    createComment: (issue: number, body: string) => Promise<FixtureComment>;
  };
  published: string[];
  tasks: unknown[];
  comments: FixtureComment[];
  saved: () => Promise<SavedExploreRun>;
}

// `exploreFixture` is untyped JavaScript whose results are `any`; this gives the tests the shape they read.
export const exploreFixture = untypedExploreFixture as (
  t: TestContext,
) => Promise<ExploreFixture>;

export function publishArgs(
  f: Pick<ExploreFixture, "args">,
  state: Pick<SavedExploreRun, "runId">,
) {
  return [
    "explore",
    "publish",
    "--repo",
    f.args[2]!,
    "--issue",
    "9",
    "--run-id",
    state.runId,
    "--state-dir",
    join(f.args[2]!, "state"),
  ];
}
