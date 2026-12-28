// Typed view of the Explore activity fixtures for the `explore-activity-*.test.ts` files. The fixtures themselves are
// untyped JavaScript whose results are `any`; this gives the tests the shapes they read. Not a test file.
import type { runExploreCommand } from "./explore.ts";
import type { releaseLease } from "./lease.ts";
import {
  fakeTracker as untypedFakeTracker,
  operations as untypedOperations,
} from "./activity-fixtures.ts";
import { withExploreFixture as untypedWithExploreFixture } from "./explore-activity-fixtures.ts";

type Operation = "read" | "add" | "remove";

export interface FakeTracker {
  labels: string[];
  calls: { operation: string }[];
}

interface TrackerOptions {
  labels?: string[];
  observe?: (operation: Operation) => Promise<void> | void;
  hooks?: Partial<Record<Operation, () => unknown>>;
}

export const fakeTracker = untypedFakeTracker as (
  options?: TrackerOptions,
) => FakeTracker;

export const operations = untypedOperations as (
  tracker: FakeTracker,
) => string[];

interface Issue {
  number: number;
  title: string;
  body: string;
  comments: number;
}

interface Github {
  getIssue: () => Promise<Issue>;
  listComments: () => Promise<unknown[]>;
  lockConversation: () => Promise<"locked" | "already-locked">;
  createComment: (issue: number, body: string) => Promise<unknown>;
}

interface PhaseContext {
  readyForFirstTurn: () => Promise<void>;
}

export interface SeamOptions {
  tracker?: FakeTracker;
  createComment?: (issue: number, body: string) => Promise<void>;
  run?: (phase: unknown, context: PhaseContext) => Promise<unknown>;
  close?: () => Promise<void>;
  reportsReadiness?: boolean;
  githubOverrides?: Partial<Github> & {
    getReference?: () => Promise<{ title: string }>;
  };
  runnerFailure?: Error;
}

export interface ActivityDependencies {
  createExploreGithub: () => Promise<Github>;
  createPhaseRunner: () => Promise<unknown>;
  saveRecord?: (path: string, contents: string) => Promise<void>;
  removeRunOutput?: (path: string) => Promise<void>;
  releaseLease?: typeof releaseLease;
}

export interface SavedExplore {
  taskId: string;
  runId: string;
  terminationReason?: string | null;
  finalEndedAt?: string;
  investigationOutcome?: string;
  cleanupError?: string;
  errors?: unknown;
  error?: unknown;
  history?: unknown;
  sourceAssociation?: unknown;
  events?: { type?: string; attempt?: string }[];
  activity?: {
    policy?: string;
    attempt?: string;
    skipReason?: string;
    sync?: { status?: string };
  };
  runRepository?: { currentHead?: string; repositoryPath?: string };
  publication?: { status?: string };
  [field: string]: unknown;
}

interface RunOptions {
  call?: typeof runExploreCommand;
}

interface RunResult {
  out: string[];
  err: string[];
  code: number;
}

interface RejectedRun {
  out: string[];
  err: string[];
  thrown: Error;
}

export interface ExploreActivityFixture {
  source: string;
  canonical: string;
  alias: string;
  alternate: string;
  git: (cwd: string, ...args: string[]) => string;
  seams: (options?: SeamOptions) => {
    github: Github;
    published: string[];
    phaseRunners: true[];
    dependencies: ActivityDependencies;
  };
  args: (extra?: string[]) => string[];
  run: {
    (
      args: string[],
      dependencies: ActivityDependencies,
      options: RunOptions & { rejects: true },
    ): Promise<RejectedRun>;
    (
      args: string[],
      dependencies: ActivityDependencies,
      options?: RunOptions,
    ): Promise<RunResult>;
  };
  savedExplore: (directory?: string) => Promise<SavedExplore>;
}

export const withExploreFixture = untypedWithExploreFixture as (
  body: (fixture: ExploreActivityFixture) => Promise<void>,
) => Promise<void>;

export const gitConfig = (fixture: ExploreActivityFixture, ...args: string[]) =>
  fixture.git(fixture.source, ...args);
