// Shared fixtures of the `report*.test.ts` files: a coordinator identity, heads, a task, a fake tracker client, the
// report options, a fake engine runner, a temporary state directory, an invalid-result run and a checks-failed run.
// Not a test file.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIssueReporter } from "./report.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { ReasonKind } from "./reason-kind.ts";
import type { WriterIdentity } from "./writer-session.ts";

export interface Comment {
  id: number;
  body: string;
}
type Call = [kind: string, issue: number, id?: number];
// A phase override of a fake runner: what the phase returns, or throws, for the context the engine passed.
export type PhaseFake = (context: PhaseContext) => unknown;
// The reporter's options, read from the parameter of `createIssueReporter`.
export type ReporterOptions = Parameters<typeof createIssueReporter>[0];

// What the report tests read of the saved run `runTask` returns, which the engine types as `{}`.
export interface ReportRun {
  status?: string;
  error?: string;
  questions?: string[];
  correctionCycles?: number;
  report?: { status: string; commentId?: number; error?: string; body: string };
  reportHistory?: { status: string }[];
  implementationReport?: { blocker?: string; diffSummary?: string };
  checkAttempts?: { result: string }[];
  writerIdentity?: WriterIdentity;
}

// A failing check of a checks-failed attempt and where it came from: the recorded attribution, its reason and the
// evidence the engine recorded for it. The evidence is `unknown` because its shape depends on the reason: a
// `{ commit }` for some, `{ command, exitCode }` or `{ command, timedOutAfterMs }` for setup failures.
export interface CheckAttribution {
  check: string;
  attribution: string;
  reason?: string;
  evidence?: unknown;
}

// The checks run on the starting commit: its commit and, when recorded, the findings that name its failures.
export interface BaselineChecks {
  commit: string;
  findings?: string[];
}

// The saved checks-failed run the report tests build: each attempt's failing checks and where each came from, and the
// baseline on the starting commit. Optional fields are the ones a test omits or deletes.
export interface ChecksFailedRun {
  taskId: string;
  status: string;
  startingCommit: string;
  currentHead: string;
  checkAttempts: {
    attempt: number;
    head: string;
    result: string;
    attribution: CheckAttribution[];
  }[];
  baselineChecks: BaselineChecks;
  history: unknown[];
  publication?: { branch: string };
}

// The saved run `invalidResultState` builds; tests change its check attempts and its history entry.
export interface InvalidResultRun {
  taskId: string;
  status: string;
  reasonKind: ReasonKind;
  reason: string;
  startingCommit: string;
  currentHead: string;
  executionConfig: { runner: string; repositoryPath: string; branch: string };
  runRepository?: { repositoryPath: string };
  publication?: { commit: string | undefined };
  checkAttempts: {
    attempt: number;
    head: string;
    result: string;
    findings?: string[];
    error?: string;
  }[];
  history: {
    phase: string;
    status: string;
    error: string;
    modelWork?: { head: string };
    invalidResult: {
      kind: string;
      error: string;
      blocks: string[];
      turns: {
        kind: string;
        error: string;
        blocks: string[];
        evidence: string;
      }[];
    };
    checksError?: string;
    commits?: { sha: string }[];
  }[];
  raw: string;
  error: string;
}

export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const HEAD = "1".repeat(40);
export const NEXT = "3".repeat(40);
export const FIXED = "4".repeat(40);
export const task = {
  id: "report-task",
  title: "T",
  request: "Do it",
  input: { head: HEAD },
};
export const prText = {
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
};
export const target = { repo: "owner/repo", issue: 7 };

// Fake tracker client: simulated publication only, never touches GitHub or `gh`.
export function fakeClient(existing: Comment[] = []) {
  const comments = [...existing];
  const calls: Call[] = [];
  return {
    comments,
    calls,
    async listComments(issue: number) {
      calls.push(["list", issue]);
      return comments;
    },
    async createComment(issue: number, body: string) {
      calls.push(["create", issue]);
      const comment = { id: comments.length + 1, body };
      comments.push(comment);
      return comment;
    },
    async updateComment(issue: number, id: number, body: string) {
      calls.push(["update", issue, id]);
      const comment = comments.find((item) => item.id === id);
      if (!comment) throw new Error("comment not found");
      comment.body = body;
      return comment;
    },
  };
}

export function reportOptions(client: ReturnType<typeof fakeClient>) {
  return {
    coordinatorIdentity,
    report: {
      ...target,
      reporter: createIssueReporter({
        session: fakeWriterSession({ mode: "explicit-credential" }),
        client,
      } as ReporterOptions),
    },
  };
}

export function runner(overrides: Record<string, PhaseFake> = {}) {
  return {
    async run(phase: string, context: PhaseContext) {
      if (overrides[phase]) return overrides[phase](context);

      if (phase === "implementation")
        return {
          result: "implemented",
          head: NEXT,
          ...prText,
          summary: "Added the loader.",
          choices: ["Chose YAML over JSON."],
        };
      if (phase === "checks") return { result: "passed" };
      return {
        result: "approved",
        reviewedHead: context.currentHead,
      };
    },
  };
}

export async function withState(body: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "factory-report-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// An implementation or correction run that ended `needs-human` because the model's result block was still invalid
// after the resume, as the engine records it.
export function invalidResultState({
  head,
  published = false,
}: { head?: string; published?: boolean } = {}): InvalidResultRun {
  const raw = '{"result":"implemented","summary":"Trusted?"}```</summary>';
  const error =
    "Unexpected non-whitespace character after JSON at position 3015";
  return {
    taskId: "invalid-task",
    status: "needs-human",
    reasonKind: "invalid-result",
    reason: `The implementation phase's <factory-result> block was still invalid after the resume: ${error}`,
    startingCommit: "1".repeat(40),
    currentHead: head ?? "1".repeat(40),
    executionConfig: {
      runner: "sandcastle",
      repositoryPath: "/work/repo",
      branch: "factory/issue-37",
    },
    runRepository: { repositoryPath: "/run/repository" },
    ...(published ? { publication: { commit: head } } : {}),
    checkAttempts: head
      ? [{ attempt: 1, head, result: "passed", findings: [] }]
      : [],
    history: [
      {
        phase: "implementation",
        status: "invalid-result",
        error: `agent result did not contain valid JSON: ${error}`,
        ...(head ? { modelWork: { head } } : {}),
        invalidResult: {
          kind: "invalid",
          error,
          blocks: [raw],
          turns: [1, 2].map((turn) => ({
            kind: "invalid",
            error,
            blocks: [raw],
            evidence: `evidence/invalid-task/implementation-attempt-001-${turn}.json`,
          })),
        },
      },
    ],
    raw,
    error,
  };
}
