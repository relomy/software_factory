// The failure handler of an Explore run: records how the investigation ended and, on the overall deadline, publishes
// in a separate bounded window the report of a finished investigation, or a partial one built from the latest usable
// draft. Private to `coordinator/explore.ts`.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dropReviewFields } from "../architecture-review-result.ts";
import { closeExecution, retainExecutionLease } from "../execution-cleanup.ts";
import { dropLeadFields, resultShapeError } from "../result-shape.ts";
import { validateExploreTarget } from "./github.ts";
import { endTiming } from "./progress.ts";
import type { ExploreOutput, ExploreRun } from "./progress.ts";
import { errorMessageText } from "../error-output.ts";
import { stopCodeOf } from "../stop-code.ts";

// `deadlineExpired` is passed by value: it is only read before the first `await`, after the last write to it.
type FailureRun = Pick<
  ExploreRun,
  | "state"
  | "options"
  | "progress"
  | "repo"
  | "signal"
  | "lease"
  | "save"
  | "createGithub"
  | "draftDirectory"
  | "retainExperiments"
  | "renderReport"
  | "renderDeadlineReport"
>;

export async function handleExploreFailure(
  run: FailureRun,
  error: unknown,
  deadlineExpired: boolean,
) {
  const {
    state,
    options,
    progress,
    repo,
    signal,
    lease,
    save,
    createGithub,
    draftDirectory,
    retainExperiments,
    renderReport,
    renderDeadlineReport,
  } = run;
  endTiming(state);
  state.error = errorMessageText(error);
  state.stopCode = stopCodeOf(error);
  if (state.stopCode === "refusal" && progress.stage === "context-loading")
    state.terminationReason = "model-refused";
  else if (progress.stage !== "publication")
    state.terminationReason = `${progress.stage}-failure`;
  // A candidate filing fails after the report is published, which it stays.
  else if (state.publication.status !== "published")
    state.publication = {
      ...state.publication,
      status: "failed",
      error: state.error,
    };
  if (signal.aborted)
    state.terminationReason = deadlineExpired ? "deadline" : "interrupted";
  if (signal.aborted && progress.stage === "publication") {
    retainExecutionLease(
      lease,
      new Error("Publication aborted; termination is unconfirmed"),
    );
    state.cleanupError = lease.cleanupError;
    // The retained lock and `cleanupError` refuse the publish these errors name, so each must say what clears them.
    for (const field of ["candidateFilingError", "reviewCloseError"] as const)
      if (state[field])
        state[field] =
          `${state[field]} Before publishing, verify the previous execution and all its children stopped, then clear \`cleanupError\` from the saved record and remove the lease file that \`status\` lists (docs/coordinator/issue-activity.md#stranded-lock).`;
  }
  if (deadlineExpired && progress.stage !== "publication") {
    // A finished investigation whose close the deadline passed during keeps its report: no draft replaces it.
    const finished =
      state.investigationOutcome === null ? undefined : state.report;
    let deadlineDraft: ExploreOutput | undefined;
    const deadlineReport = () =>
      finished ?? renderDeadlineReport(deadlineDraft);
    if (finished === undefined) {
      try {
        if (!lstatSync(draftDirectory).isDirectory())
          // oxlint-disable-next-line eslint/preserve-caught-error -- This is a new draft-validation failure, independent of the outer investigation error.
          throw new Error("Draft directory is not a directory");
        const draftNames = readdirSync(draftDirectory)
          .filter((name) => /^\d{4,}\.json$/u.test(name))
          .sort((a, b) => Number(b.slice(0, -5)) - Number(a.slice(0, -5)));
        for (const name of draftNames) {
          const path = join(draftDirectory, name);
          try {
            const stat = lstatSync(path);
            if (!stat.isFile() || stat.size > 60_000) continue;
            const draft = JSON.parse(
              readFileSync(path, "utf8"),
            ) as ExploreOutput;
            const { architectureReview } = state;
            if (
              resultShapeError("exploration", draft, {
                architectureReview,
                areasOptional: true,
              })
            )
              continue;
            if (architectureReview) dropLeadFields(draft);
            else dropReviewFields(draft);
            retainExperiments(draft);
            const report = renderReport(draft, true);
            if (report.length > 60_000) continue;
            state.latestDraft = path;
            deadlineDraft = draft;
            state.report = report;
            break;
          } catch {
            // A write interrupted before its atomic rename is not a usable draft.
          }
        }
      } catch (caughtError) {
        state.draftError = String(caughtError);
      }
    }
    state.report = deadlineReport();
    save();
    try {
      await closeExecution(progress.runner, {
        discard: !state.runRepository,
      });
    } catch (caughtError) {
      state.cleanupError = String(caughtError);
      retainExecutionLease(lease, caughtError);
      throw caughtError;
    }
    // The investigation signal is expired. Give only the host-side publication
    // a separate, bounded cleanup window; never start another investigation.
    const publicationController = new AbortController();
    const publicationTimer = setTimeout(
      () =>
        publicationController.abort(
          new Error("Deadline report publication timed out"),
        ),
      30_000,
    );
    let abort!: () => void;
    try {
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(publicationController.signal.reason);
        publicationController.signal.addEventListener("abort", abort, {
          once: true,
        });
      });
      const comment = await Promise.race([
        (async () => {
          const publisher = await createGithub({
            repo,
            signal: publicationController.signal,
          });
          validateExploreTarget(
            await publisher.getIssue(options.issue),
            options.issue,
          );
          publicationController.signal.throwIfAborted();
          state.writerIdentity = publisher.identity;
          state.report = deadlineReport();
          if (state.report.length > 60_000)
            throw new Error(
              "Explore report exceeds GitHub comment size; saved locally without truncation",
            );
          state.publication = { status: "publishing", attempts: 1 };
          save();
          return publisher.createComment(options.issue, state.report);
        })(),
        interrupted,
      ]);
      if (!comment?.id)
        // oxlint-disable-next-line eslint/preserve-caught-error -- Missing publication identity is a new failure, independent of the outer investigation error.
        throw new Error(
          "GitHub publication returned no comment identity; publication is unconfirmed",
        );
      state.publication = {
        ...state.publication,
        status: "published",
        comment,
      };
    } catch (caughtError) {
      if (publicationController.signal.aborted) {
        retainExecutionLease(
          lease,
          new Error("Deadline publication aborted; termination is unconfirmed"),
        );
        state.cleanupError = lease.cleanupError;
      }
      state.publication = {
        ...state.publication,
        status: "failed",
        error: String(caughtError),
      };
    } finally {
      clearTimeout(publicationTimer);
      publicationController.signal.removeEventListener("abort", abort);
    }
  }
}
