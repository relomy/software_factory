// Shared fixtures for the activity-label tests: a fake label tracker and scripted phase runners that end a run
// in each saved terminal status. Not a test file; it holds no assertions.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { prTextFields } from "./pull-request-text-fixtures.ts";

type Operation = "read" | "add" | "remove";

// What a label operation is asked: the issue, and for an add or a remove the label.
interface LabelRequest {
  repo?: string;
  issue?: number;
  signal?: AbortSignal;
  label?: string;
}

interface TrackerCall extends LabelRequest {
  operation: Operation;
}

interface TrackerOptions {
  labels?: string[];
  observe?: (operation: Operation, request: LabelRequest) => unknown;
  hooks?: {
    read?: (
      request: LabelRequest,
      labels: string[],
    ) => string[] | Promise<string[]>;
    add?: (request: LabelRequest, labels: string[]) => unknown;
    remove?: (request: LabelRequest, labels: string[]) => unknown;
  };
}

// The part of a saved run `outcomeOf` reads.
interface OutcomeState {
  status?: unknown;
  currentHead?: unknown;
  error?: unknown;
  failedPhase?: unknown;
  reasonKind?: unknown;
  correctionCycles?: unknown;
  questions?: unknown;
  history?: { phase?: unknown; status?: unknown }[];
  report?: unknown;
  writerIdentity?: unknown;
}

export const HEAD = "1".repeat(40);
export const NEXT = "3".repeat(40);
export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const SOURCE = { repo: "o/r", issue: 7 };

export function taskNamed(id: string) {
  return { id, title: "Request", request: "Do it", input: { head: HEAD } };
}

export const implemented = (head: string) => ({
  result: "implemented",
  head,
  ...prTextFields,
});

// Scripted outcomes keyed by the terminal status they end in. `calls` records the phases the runner saw.
export function scenario(name: string, calls: string[] = []) {
  const run = async (
    phase: string,
    context: { baseline?: boolean; currentHead?: string },
  ) => {
    if (!context.baseline) calls.push(phase);
    if (name === "failed") {
      throw new Error("phase exploded");
    }
    if (phase === "implementation")
      return name === "needs-human"
        ? { result: "question", questions: ["Which one?"] }
        : implemented(NEXT);
    if (phase === "checks")
      return name === "checks-failed"
        ? { result: "failed", findings: ["red"] }
        : { result: "passed" };
    return { result: "approved", reviewedHead: context.currentHead };
  };
  return { run };
}

export const expectedStatus = {
  "human-review": "human-review",
  "needs-human": "needs-human",
  "checks-failed": "checks-failed",
  failed: "failed",
};

// The tracker an activity run talks to. `observe(operation, call)` runs before each call takes effect, so a
// test can inspect what was saved at that moment. `labels` is the remote label set (mutable).
export function fakeTracker({
  labels = ["bug"],
  observe,
  hooks = {},
}: TrackerOptions = {}) {
  const calls: TrackerCall[] = [];
  const tracker = {
    labels,
    calls,
    async lockConversation() {
      return "locked" as const;
    },
    async readIssueLabels(request: LabelRequest) {
      calls.push({ operation: "read", ...request });
      await observe?.("read", request);
      if (hooks.read) return hooks.read(request, labels);
      return [...labels];
    },
    async addIssueLabel(request: LabelRequest) {
      calls.push({ operation: "add", ...request });
      await observe?.("add", request);
      if (hooks.add) return hooks.add(request, labels);
      if (!labels.includes(request.label!)) labels.push(request.label!);
    },
    async removeIssueLabel(request: LabelRequest) {
      calls.push({ operation: "remove", ...request });
      await observe?.("remove", request);
      if (hooks.remove) return hooks.remove(request, labels);
      const index = labels.indexOf(request.label!);
      if (index >= 0) labels.splice(index, 1);
    },
  };
  return tracker;
}

export const operations = (tracker: { calls: { operation: string }[] }) =>
  tracker.calls.map((call) => call.operation);

export async function savedState(stateDirectory: string, id: string) {
  return JSON.parse(
    await readFile(join(stateDirectory, `${id}.json`), "utf8"),
  ) as Record<string, unknown>;
}

// What must not differ between an activity run and its control: the outcome, work and phase record.
export function outcomeOf(
  state: OutcomeState & object,
): Record<string, unknown> {
  return {
    status: state.status,
    currentHead: state.currentHead,
    error: state.error ?? null,
    failedPhase: state.failedPhase ?? null,
    reasonKind: state.reasonKind ?? null,
    correctionCycles: state.correctionCycles,
    questions: state.questions ?? null,
    history: state.history!.map((entry) => [entry.phase, entry.status]),
    report: state.report ?? null,
    writerIdentity: state.writerIdentity ?? null,
  };
}
