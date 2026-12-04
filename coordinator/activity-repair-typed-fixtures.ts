// Typed view of the activity and activity-repair fixtures for the `activity*.test.ts` files. The fixtures themselves
// are untyped JavaScript whose results are `any`; this gives the tests the shapes they read. Not a test file.
import assert from "node:assert/strict";
import {
  fakeTracker as untypedFakeTracker,
  operations as untypedOperations,
  savedState as untypedSavedState,
} from "./activity-fixtures.mjs";
import {
  abandonSaved as untypedAbandonSaved,
  crashedRun as untypedCrashedRun,
  endedRun as untypedEndedRun,
  stuckTracker as untypedStuckTracker,
  withCanonical as untypedWithCanonical,
} from "./activity-repair-fixtures.mjs";
import { createProcessDiagnostics as untypedCreateProcessDiagnostics } from "./process-diagnostics.mjs";

type Operation = "read" | "add" | "remove";

/** The request a label operation takes. */
interface LabelRequest {
  repo: string;
  issue: number;
  signal: AbortSignal;
  label?: string;
}

/** The request an add or a removal takes. */
interface LabelChange extends LabelRequest {
  label: string;
}

/** One call the fake tracker saw. */
interface TrackerCall {
  operation: string;
  repo?: string;
  issue?: number;
  label?: string;
  signal?: AbortSignal;
}

/** The fake label tracker: its remote labels, the calls it saw and its label operations. */
export interface FakeTracker {
  labels: string[];
  calls: TrackerCall[];
  changed?: boolean;
  readIssueLabels(request: LabelRequest): Promise<string[]>;
  addIssueLabel(request: LabelRequest): Promise<unknown>;
  removeIssueLabel(request: LabelRequest): Promise<unknown>;
}

interface TrackerOptions {
  labels?: string[];
  observe?: (operation: Operation) => Promise<void> | void;
  hooks?: {
    read?: (request: LabelRequest, labels: string[]) => unknown;
    add?: (request: LabelChange, labels: string[]) => unknown;
    remove?: (request: LabelChange, labels: string[]) => unknown;
  };
}

/** A saved diagnostic of one label attempt. */
interface SavedSync {
  status?: string;
  operation?: string;
  source?: string;
  attempt?: string;
  detail?: string;
}

/** A saved event, as the tests read it. */
interface SavedEvent {
  type?: string;
  attempt?: string;
  status?: string;
  acknowledgement?: string;
  basis?: string;
  at?: string;
  reason?: string;
  execution?: { taskId?: string; kind?: string; runId?: string };
  attestation?: { stoppedWorkAttested?: boolean; evidence?: string };
}

/** The saved record of an engine execution, as the tests read and change it. */
export interface SavedRepairRecord {
  taskId: string;
  status?: string;
  error?: string;
  finishedAt?: string;
  failedPhase?: string;
  writerIdentity?: { mode: string; login: string | null };
  report?: { status?: string };
  kind?: string;
  publicationNeedsAttention?: boolean;
  sourceAssociation?: { repo: string; issue: number };
  activity: {
    label?: string;
    attempt?: string;
    policy?: string;
    skipReason?: string;
    sync: SavedSync;
    attentionSync?: SavedSync;
  };
  activityHistory: { attempt?: string; sync: SavedSync }[];
  events: SavedEvent[];
}

interface CrashedRunOptions {
  id?: string;
  tracker?: FakeTracker;
  canonicalDirectory?: string;
}

interface EndedRunOptions {
  id?: string;
  scenarioName?: string;
  tracker?: FakeTracker;
  resumeChecks?: boolean;
  unfinished?: boolean;
  canonicalDirectory?: string;
}

/** The temporary canonical directory, its physical aliases and an unmanaged alternate. */
interface Canonical {
  root: string;
  canonical: string;
  aliases: string[];
  alternate: string;
}

export const fakeTracker = untypedFakeTracker as (
  options?: TrackerOptions
) => FakeTracker;

export const operations = untypedOperations as (
  tracker: FakeTracker
) => string[];

export const savedState = untypedSavedState as (
  stateDirectory: string,
  id: string
) => Promise<SavedRepairRecord>;

// A run record printed or saved as JSON text (the CLI prints the saved run as its summary), read like `savedState`.
export function parseSaved(text: string | undefined) {
  assert.ok(text !== undefined, "no JSON text to parse");
  return JSON.parse(text) as SavedRepairRecord;
}

export const stuckTracker = untypedStuckTracker as (
  labels?: string[]
) => FakeTracker;

export const endedRun = untypedEndedRun as (
  state: string,
  options?: EndedRunOptions
) => Promise<{ runId: string }>;

export const crashedRun = untypedCrashedRun as (
  state: string,
  options?: CrashedRunOptions
) => Promise<{ tracker: FakeTracker; runId: string; saved: SavedRepairRecord }>;

export const abandonSaved = untypedAbandonSaved as (
  state: string,
  id: string
) => Promise<{ event: SavedEvent }>;

// Its inferred `runId` is a UUID, the default it generates; the fixtures name runs `run-<id>-<random>`.
export const createProcessDiagnostics =
  untypedCreateProcessDiagnostics as (options: {
    diagnosticsDirectory: string;
    taskId: string;
    runId: string;
  }) => { record: (event: string) => void };

export const withCanonical = untypedWithCanonical as (
  body: (fixture: Canonical) => Promise<void>
) => Promise<void>;
