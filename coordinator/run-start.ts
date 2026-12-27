// The facts of this invocation that a run records once its saved run is loaded or created: when it was requested and
// started, the diagnostics link, the report target, the writer identity, and the starting commit or the reviewed pull
// request. `runTask` calls it where this code was written, under its lease and cleanup.
import { persist } from "./run-persistence.ts";
import type { ReportTarget } from "./report.ts";
import type { WriterIdentity } from "./writer-session.ts";
import {
  linkDiagnostics,
  reportRecoveries,
  reportTargets,
} from "./run-outcome.ts";
import type { RunTiming } from "./run-timing.ts";
import type { SavedRun } from "./saved-run-resume.ts";

export interface ReviewedPullRequest {
  number: number;
  branch: string;
  factoryOwned?: boolean;
  head: string;
  url: string;
  draft: boolean;
  title: string;
  body: string;
  comparison: object;
}

export interface SeedOptions {
  report?: ReportTarget;
  retryEnded?: boolean;
  resumePublication?: boolean;
  diagnosticsRunId?: string;
  timing?: RunTiming;
  writerIdentity?: WriterIdentity;
  reviewPullRequest?: ReviewedPullRequest;
  replay?: boolean;
  replayHead?: string;
}

interface SeedTask {
  title?: string | null;
  request?: string | null;
  input: { comments?: unknown };
}

export async function seedRun(
  state: SavedRun,
  statePath: string,
  task: SeedTask,
  startingCommit: string | undefined,
  writerIdentity: SeedOptions["writerIdentity"],
  options: SeedOptions,
) {
  const {
    retryEnded = false,
    resumePublication = false,
    diagnosticsRunId,
    reviewPullRequest,
  } = options;
  // A resumed run holds an earlier invocation's times, which are not this one's.
  if (options.timing) state.timing = options.timing;
  else delete state.timing;
  await persist(statePath, state);
  if (
    !retryEnded &&
    typeof diagnosticsRunId === "string" &&
    diagnosticsRunId.length > 0
  ) {
    linkDiagnostics(state, diagnosticsRunId);
    await persist(statePath, state);
  }
  if (options.report) reportTargets.set(state, options.report);
  if (resumePublication) reportRecoveries.add(state);
  if (writerIdentity) {
    // Visible, never silent: which identity the production writers used (explicit credential or gh fallback).
    // `none` (--no-writers) is recorded explicitly rather than left absent.
    state.writerIdentity = {
      mode: writerIdentity.mode,
      login:
        writerIdentity.mode === "none" ? null : (writerIdentity.login ?? null),
    };
    await persist(statePath, state);
  }
  if (startingCommit) {
    state.startingCommit = startingCommit;
    state.request = {
      title: task.title ?? null,
      request: task.request ?? null,
      comments: task.input.comments ?? [],
    };
    state.events.push({
      type: "implementation-started",
      startingCommit,
      ref: "main",
      at: new Date().toISOString(),
    });
    await persist(statePath, state);
  }

  if (reviewPullRequest) {
    // The run starts from the pull request's current head, which is recorded as its starting commit (and
    // stays the identity every publication guard checks). What the reviewer compares against is separate:
    // the merge-base with the target branch, recorded here with the target tip it was derived from.
    state.startingCommit = reviewPullRequest.head;
    state.pullRequestReview = {
      number: reviewPullRequest.number,
      branch: reviewPullRequest.branch,
      factoryOwned: reviewPullRequest.factoryOwned !== false,
      ...reviewPullRequest.comparison,
    };
    state.publication = {
      branch: reviewPullRequest.branch,
      commit: reviewPullRequest.head,
      startingCommit: reviewPullRequest.head,
      pullRequest: {
        number: reviewPullRequest.number,
        url: reviewPullRequest.url,
        draft: reviewPullRequest.draft,
        title: reviewPullRequest.title,
        body: reviewPullRequest.body,
      },
    };
    if (options.replay) {
      state.replay = true;
      if (options.replayHead) state.replayHead = options.replayHead;
    }
    state.events.push({
      type: "pull-request-review-started",
      number: reviewPullRequest.number,
      startingCommit: reviewPullRequest.head,
      ...reviewPullRequest.comparison,
      at: new Date().toISOString(),
    });
    await persist(statePath, state);
  }
}
