// Run admission: what `run` checks and reads before a run starts (the saved record, its route, the task and its starting commit). Hides where the task comes from and which refusals (ADR 0007) and retries (ADR 0010) apply.
import { resolve } from "node:path";
import { writePublicationSummary } from "./actions-summary.mjs";
import { issueNeedsAttention } from "./activity.ts";
import type { RunOptions } from "./cli-options.ts";
import { defaultStateDirectory, loadTask, resolveMainTip } from "./engine.ts";
import { readSavedState, type HostAccess } from "./execution-inputs.ts";
import { executionRun } from "./execution-run.ts";
import { repositorySlug } from "./host-git.mjs";
import {
  needsCurrentTask,
  routeImplementRequest,
} from "./implement-routing.mjs";
import { issueTaskId, taskFromIssue } from "./issue-task.ts";
import { publicationBranch } from "./publication.ts";
import { retainedPublicationCommit } from "./publication-summary.ts";
import {
  publicationNeedsOperator,
  publicationRecoveryProblem,
} from "./recovery-classification.ts";
import { resolveSourceIssue } from "./source-association-request.ts";

export interface AdmittedTask {
  id: string;
  title?: string;
  request?: string;
  input: { head?: string; comments?: unknown };
}

type SavedRecord = Awaited<ReturnType<typeof readSavedState>>;

// What the rest of `executeRun` reads from admission; the route, the routed task, the saved record and the resolved
// repository stay inside `admitRun`.
export interface RunAdmission {
  task: AdmittedTask;
  savedPublication: SavedRecord;
  resumePublication: boolean;
  retryEnded: boolean;
  startingCommit: string | undefined;
  sourceIssue: ReturnType<typeof resolveSourceIssue>;
  stateDirectory: string;
}

// `kind` is an in-memory discriminant, never persisted: derived from `--review-pr`, it says whether the task has its
// head yet. A PR-head review has none until `resolveReviewPullRequest` reads the pull request; any other run has it
// (`loadTask` and `startingCommit` supply it). The exception is `--recover-publication`, whose `head` is the saved
// record's `inputIdentity?.head` and can be undefined; `resolveExecutionInputs` never reads it there, because its
// `resumeChecks || resumePublication` branch comes first.
export type Admission = Omit<RunAdmission, "task"> &
  (
    | { kind: "run"; task: AdmittedTask & { input: { head: string } } }
    | { kind: "review"; task: AdmittedTask }
  );

// Mutates `options` (`branch`); returning an immutable result instead is design debt.
// Four non-null assertions and one narrowing assertion, each a link the types cannot express across separate values (a
// runtime guard would be new behaviour): `resolvedRepository!` twice (`--recover-publication` and `--route-saved-state`
// both require `--issue`, which sets `resolvedRepository`: validateRunOptions, validateRouteFlagUsage; the issue fetch
// runs only under `--issue`), `recoveryTaskId!` (a
// saved publication exists only when `recoveryTaskId` read it), `options.task!` (a run with no prebuilt `request` and no
// `--issue` has `--task`: validateRunOptions refuses it otherwise), and the "run" task's head (present, except under
// `--recover-publication`; see `Admission`).
export async function admitRun(
  options: RunOptions,
  request: { task: AdmittedTask } | undefined,
  {
    fetchIssue,
    setRequestSummary,
    summarizeInActions,
    hostAccess,
  }: {
    fetchIssue: (repo: string, issue: number) => Promise<unknown>;
    setRequestSummary: (facts: unknown) => void;
    summarizeInActions: boolean;
    hostAccess?: HostAccess;
  }
): Promise<Admission> {
  // Keep closed fallback facts until the route is known. Errors still propagate to the CLI.
  const routingInputUnavailable = {
    route: "refuse",
    code: "routing-input-unavailable",
  };
  if (options.routeSavedState) setRequestSummary(routingInputUnavailable);
  // Only direct issue input names a source issue; a task name, text or report destination never does.
  const resolvedRepository =
    options.issue !== undefined
      ? repositorySlug(resolve(options.repositoryPath))
      : undefined;
  const stateDirectory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  const recoveryTaskId =
    options.recoverPublication || options.routeSavedState
      ? issueTaskId(resolvedRepository!.replaceAll("/", "-"), options.issue)
      : undefined;
  if (options.routeSavedState)
    setRequestSummary({ route: "refuse", code: "unavailable-record" });
  const savedRecord = recoveryTaskId
    ? await readSavedState(stateDirectory, recoveryTaskId)
    : undefined;
  let requestRoute;
  let routedTask;
  const fetchIssueTask = () =>
    taskFromIssue(
      {
        repo: resolvedRepository!,
        issue: options.issue,
        noWriters: options.noWriters,
      },
      { fetchIssue }
    );
  if (options.routeSavedState) {
    requestRoute = routeImplementRequest(savedRecord);
    if (needsCurrentTask(requestRoute)) {
      setRequestSummary(routingInputUnavailable);
      routedTask = await fetchIssueTask();
      routedTask.input.head = resolveMainTip({
        repositoryPath: resolve(options.repositoryPath),
      });
      requestRoute = routeImplementRequest(savedRecord, { task: routedTask });
    }
    if (requestRoute.route === "refuse") {
      setRequestSummary(requestRoute);
      throw new Error(requestRoute.message);
    }
  }
  setRequestSummary(
    requestRoute?.route === "retry"
      ? {
          route: "retry",
          runId: executionRun(savedRecord, recoveryTaskId).runId,
          status: savedRecord.status,
          reason: requestRoute.basis,
          runNumber: (savedRecord.runNumber ?? 1) + 1,
        }
      : {
          route:
            requestRoute?.route ??
            (options.recoverPublication ? "recover-publication" : "first"),
        }
  );
  const savedPublication =
    options.recoverPublication || requestRoute?.route === "recover-publication"
      ? savedRecord
      : undefined;
  if (options.recoverPublication && savedPublication) {
    const problem = publicationRecoveryProblem(savedPublication);
    if (problem) {
      if (summarizeInActions)
        await writePublicationSummary({
          taskId: savedPublication.taskId,
          state: savedPublication,
          stoppedAt: "recovery admission",
          recoverability: retainedPublicationCommit(savedPublication),
          needsAttention:
            issueNeedsAttention(savedPublication) ||
            publicationNeedsOperator(savedPublication),
          next: "Inspect the saved run and restore retained storage if needed before requesting recovery again.",
          unattended: Boolean(hostAccess),
        });
      throw new Error(problem);
    }
  }
  const resumePublication = Boolean(savedPublication);
  if (
    resumePublication &&
    (options.runner !== "sandcastle" ||
      savedPublication.executionConfig?.runner !== "sandcastle")
  )
    throw new Error(
      "Publication recovery requires the Sandcastle runner and the saved check commands"
    );
  const suppliedTask = request
    ? request.task
    : savedPublication
      ? {
          id: recoveryTaskId!,
          title: savedPublication.inputIdentity?.title,
          request: savedPublication.inputIdentity?.request,
          input: {
            head: savedPublication.inputIdentity?.head,
            comments: savedPublication.request?.comments,
          },
        }
      : (routedTask ??
        (options.issue !== undefined
          ? await fetchIssueTask()
          : await loadTask(resolve(options.task!), {
              headOptional:
                options.implementFromMain ||
                options.reviewPullRequest !== undefined,
            })));
  // The one explicit source issue: direct --issue, or --source-issue and/or the task file's input.sourceIssue (which
  // must agree). A task name, text, PR number or report destination never supplies it.
  const sourceIssue = resolveSourceIssue({
    options,
    task: suppliedTask,
    resolvedRepository,
  });
  if (options.implementFromMain)
    options.branch = publicationBranch(suppliedTask.id);
  let task: AdmittedTask = suppliedTask;
  // Resolve the main tip once so the runner and the run record agree on the actual starting commit.
  const startingCommit =
    options.implementFromMain && !resumePublication
      ? (routedTask?.input.head ??
        resolveMainTip({ repositoryPath: resolve(options.repositoryPath) }))
      : undefined;
  const retryEnded = requestRoute?.route === "retry";
  if (startingCommit)
    task = { ...task, input: { ...task.input, head: startingCommit } };
  const admission = {
    savedPublication,
    resumePublication,
    retryEnded,
    startingCommit,
    sourceIssue,
    stateDirectory,
  };
  if (options.reviewPullRequest !== undefined)
    return { ...admission, kind: "review", task };
  // The narrowing assertion named above.
  return {
    ...admission,
    kind: "run",
    task: task as AdmittedTask & { input: { head: string } },
  };
}
