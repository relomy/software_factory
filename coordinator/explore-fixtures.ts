// Typed view of `fixtures/explore.ts` for the `explore-*.test.ts` files that drive `runExploreCommand` through `main`.
// The fixture itself is untyped JavaScript whose results are `any`; this gives the tests the shapes they read. Not a
// test file.
import type { TestContext } from "node:test";
import type { MainDependencies } from "./cli-dependencies.ts";
import type { createExploreGithub } from "./explore.ts";
import type { ActiveWriterIdentity } from "./writer-session.ts";
import { exploreFixture as untypedExploreFixture } from "./fixtures/explore.ts";
import { parseReferenceState } from "./explore-reference.ts";
import { fields, list, text } from "./shape-parsers.ts";

// The fake adapter the fixture builds: only the members the tests replace or spread. What each returns is `unknown`
// because the tests deliberately return malformed values (a missing issue, a comment without an id). The fake has no
// `getReference`; a test that reads linked references adds one.
export interface FixtureGithub {
  identity: ActiveWriterIdentity;
  getIssue: (issue: number) => Promise<unknown>;
  listComments: (issue: number) => Promise<unknown[]>;
  createComment: (issue: number, body: string) => Promise<unknown>;
  createIssue: (issue: FiledIssue) => Promise<unknown>;
  listIssuesCreatedBy: (login: string) => Promise<unknown[]>;
  closeIssue: (issue: number) => Promise<unknown>;
  getReference?: (url: string) => Promise<unknown>;
  getReferenceState?: (url: string) => Promise<unknown>;
  lockConversation: (request: {
    number: number;
  }) => Promise<"locked" | "already-locked">;
}

export interface FiledIssue {
  title: string;
  body: string;
  labels: string[];
}

type GithubOptions = Parameters<typeof createExploreGithub>[0];

// Reads give the real factory `main` takes; writes accept the fake adapter, which has no `getReference` or label members.
interface FixtureDependencies extends Omit<
  MainDependencies,
  "createExploreGithub" | "createPhaseRunner"
> {
  get createExploreGithub(): typeof createExploreGithub;
  set createExploreGithub(
    create: (options: GithubOptions) => Promise<FixtureGithub>,
  );
  createPhaseRunner: NonNullable<MainDependencies["createPhaseRunner"]>;
}

export interface SavedExploreRun {
  runId: string;
  issue: number;
  report: string;
  writerIdentity: unknown;
  executionConfig: { modelSelection: unknown; claudeTokenFile?: string };
  cleanupError: string;
  terminationReason: string;
  investigationOutcome: string | null;
  latestDraft: string;
  experimentalEvidence: string;
  evidenceDirectory: string;
  evidence: unknown[];
  publication: { status: string; error: string };
  linkedContext: unknown;
  error?: unknown;
  startingCommit?: string;
  runRepository?: unknown;
  candidateIssues?: { title: string; number: number | null }[];
  candidateFilingError?: string;
  reviewIssueClosed?: boolean;
  reviewCloseError?: string;
}

interface FixtureTask {
  id: string;
  request: string;
  input: { comments: { body: string }[]; linkedContext?: unknown };
}

// What the tests read from the context `runTask` hands a runner (the typed `PhaseRunner` takes `object`).
export interface PhaseContext {
  signal: AbortSignal;
  draftDirectory: string;
  evidenceDirectory: string;
  captureEvidence: (evidence: {
    returned: { stdout: string };
  }) => Promise<{ absolutePath: string }>;
}

export interface ExploreFixture {
  args: string[];
  dependencies: FixtureDependencies;
  github: FixtureGithub;
  published: string[];
  /** The conversations the run locked, by number. */
  locked: number[];
  /** The issues the run created. */
  filed: FiledIssue[];
  /** The issues the run closed. */
  closed: number[];
  /** What the run wrote, in order. */
  writes: ("comment" | "issue" | "close")[];
  tasks: FixtureTask[];
  comments: {
    body: string;
    user?: { login: string; type?: string };
    author_association?: string;
  }[];
  head: string;
  saved: () => Promise<SavedExploreRun>;
}

// `exploreFixture` is untyped JavaScript whose results are `any`; this gives the tests the shape they read.
export const exploreFixture = untypedExploreFixture as (
  t: TestContext,
) => Promise<ExploreFixture>;

// The linked context Explore records, read through the shape parsers: each reference's status and the count of the
// references it omitted beyond its candidate bound.
export function linkedContext(value: unknown) {
  const context = fields(value, "linkedContext");
  return {
    references: list(
      context.references,
      "linkedContext.references",
      (reference, at) => ({
        status: text(fields(reference, at).status, `${at}.status`),
        state: parseReferenceState(fields(reference, at).state),
      }),
    ),
    additionalOmissions: context.additionalOmissions,
  };
}
