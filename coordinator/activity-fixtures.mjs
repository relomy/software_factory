// Shared fixtures for the activity-label tests: a fake label tracker and scripted phase runners that end a run
// in each saved terminal status. Not a test file; it holds no assertions.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const HEAD = "1".repeat(40);
export const NEXT = "3".repeat(40);
export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const SOURCE = { repo: "o/r", issue: 7 };

export function taskNamed(id) {
  return { id, title: "Request", request: "Do it", input: { head: HEAD } };
}

export const implemented = (head) => ({
  result: "implemented",
  head,
  prTitle: "feat: update behavior",
  prBody: "## Summary\nChange",
});

// Scripted outcomes keyed by the terminal status they end in. `calls` records the phases the runner saw.
export function scenario(name, calls = []) {
  const run = async (phase, context) => {
    if (!context.baseline) calls.push(phase);
    if (name === "failed") {
      if (phase === "readiness") return { result: "ready" };
      throw new Error("phase exploded");
    }
    if (name === "triage" && phase === "readiness")
      return { result: "not-ready", reason: "needs detail" };
    if (phase === "readiness") return { result: "ready" };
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
  triage: "triage",
  "readiness-complete": "readiness-complete",
};

// The tracker an activity run talks to. `observe(operation, call)` runs before each call takes effect, so a
// test can inspect what was saved at that moment. `labels` is the remote label set (mutable).
export function fakeTracker({ labels = ["bug"], observe, hooks = {} } = {}) {
  const calls = [];
  const tracker = {
    labels,
    calls,
    async readIssueLabels(request) {
      calls.push({ operation: "read", ...request });
      await observe?.("read", request);
      if (hooks.read) return hooks.read(request, labels);
      return [...labels];
    },
    async addIssueLabel(request) {
      calls.push({ operation: "add", ...request });
      await observe?.("add", request);
      if (hooks.add) return hooks.add(request, labels);
      if (!labels.includes(request.label)) labels.push(request.label);
    },
    async removeIssueLabel(request) {
      calls.push({ operation: "remove", ...request });
      await observe?.("remove", request);
      if (hooks.remove) return hooks.remove(request, labels);
      const index = labels.indexOf(request.label);
      if (index >= 0) labels.splice(index, 1);
    },
  };
  return tracker;
}

export const operations = (tracker) =>
  tracker.calls.map((call) => call.operation);

export async function savedState(stateDirectory, id) {
  return JSON.parse(await readFile(join(stateDirectory, `${id}.json`), "utf8"));
}

// What must not differ between an activity run and its control: the outcome, work and phase record.
export function outcomeOf(state) {
  return {
    status: state.status,
    currentHead: state.currentHead,
    error: state.error ?? null,
    failedPhase: state.failedPhase ?? null,
    reasonKind: state.reasonKind ?? null,
    correctionCycles: state.correctionCycles,
    questions: state.questions ?? null,
    history: state.history.map((entry) => [entry.phase, entry.status]),
    report: state.report ?? null,
    writerIdentity: state.writerIdentity ?? null,
  };
}
