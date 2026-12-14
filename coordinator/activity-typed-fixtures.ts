// Typed view of the untyped activity fixtures for the `activity*.test.ts` files: the fake label tracker, its
// operations and the temporary canonical directory. The fixtures themselves are untyped JavaScript whose results are
// `any`; this gives the tests the shapes they read. Not a test file.
import {
  fakeTracker as untypedFakeTracker,
  operations as untypedOperations,
} from "./activity-fixtures.ts";
import { withCanonical as untypedWithCanonical } from "./activity-repair-fixtures.mjs";

type Operation = "read" | "add" | "remove";

/** The request a label operation takes. */
interface LabelRequest {
  repo: string;
  issue: number;
  signal: AbortSignal;
  label?: string;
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
  lockConversation(): Promise<"locked">;
  readIssueLabels(request: LabelRequest): Promise<string[]>;
  addIssueLabel(request: LabelRequest): Promise<unknown>;
  removeIssueLabel(request: LabelRequest): Promise<unknown>;
}

interface TrackerOptions {
  labels?: string[];
  observe?: (operation: Operation) => Promise<void> | void;
  hooks?: Partial<
    Record<Operation, (request: unknown, labels: string[]) => unknown>
  >;
}

/** The temporary canonical directory, its physical aliases and an unmanaged alternate. */
interface Canonical {
  root: string;
  canonical: string;
  aliases: string[];
  alternate: string;
}

export const fakeTracker = untypedFakeTracker as (
  options?: TrackerOptions,
) => FakeTracker;

export const operations = untypedOperations as (
  tracker: FakeTracker,
) => string[];

export const withCanonical = untypedWithCanonical as (
  body: (fixture: Canonical) => Promise<void>,
) => Promise<void>;
