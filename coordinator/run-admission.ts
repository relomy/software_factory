// Run admission: what `run` checks and reads before a run starts (the saved record, its route, the task and its starting commit). Hides where the task comes from and which refusals (ADR 0007) and retries (ADR 0010) apply.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { writePublicationSummary } from "./actions-summary.ts";
import { issueNeedsAttention } from "./activity.ts";
import type { RunOptions } from "./cli-options.ts";
import { defaultStateDirectory, loadTask, resolveMainTip } from "./engine.ts";
import { readSavedState } from "./execution-inputs.ts";
import { errorExcerpt, errorMessageText } from "./error-output.ts";
import { executionRun } from "./execution-run.ts";
import { repositorySlug } from "./host-git.ts";
import {
  needsCurrentTask,
  type RouteDecision,
  routeImplementRequest,
} from "./implement-routing.ts";
import type { FetchOpenBlockers } from "./issue-blockers.ts";
import { issueTaskId, taskFromIssue } from "./issue-task.ts";
import { inputsDirectoryOf } from "./run-storage-directory.ts";
import { publicationBranch } from "./publication.ts";
import { retainedPublicationCommit } from "./publication-summary.ts";
import type { RequestRefusalFacts } from "./request-refusal.ts";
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

// Leaves the refusal's issue comment (unless `comment: false`) and, when the owner must act, its label (see
// `reportRequestRefusal`); it never throws.
type ReportRefusal = (
  refusal: Omit<RequestRefusalFacts, "repo"> & { stateDirectory: string },
) => Promise<unknown>;

const ROUTING_INPUT_UNAVAILABLE = {
  route: "refuse",
  code: "routing-input-unavailable",
};
const UNAVAILABLE_RECORD = { route: "refuse", code: "unavailable-record" };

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

// `kind` is an in-memory discriminant, never persisted: it says whether this task is an ordinary run, a PR-head review,
// or publication recovery. Reviews and publication recovery can lack a head; recovery resumes saved checks and does not
// read the task head in `resolveExecutionInputs`.
export type Admission = Omit<RunAdmission, "task"> &
  (
    | { kind: "run"; task: AdmittedTask & { input: { head: string } } }
    | { kind: "publication-recovery"; task: AdmittedTask }
    | { kind: "review"; task: AdmittedTask }
  );

// A refusal's closed facts when the issue has an open native blocker or its blockers cannot be read (fail closed).
async function blockerRefusalOf(
  fetchOpenBlockers: FetchOpenBlockers,
  repo: string,
  issue: number,
): Promise<{ code: string; message: string; cause?: string } | undefined> {
  let open: string[];
  try {
    open = await fetchOpenBlockers(repo, issue);
  } catch (error) {
    return {
      code: "blockers-unreadable",
      message:
        "The issue's blockers could not be read, so the request is refused.",
      // For the failed run only: the issue comment is closed text and never carries an error string.
      cause: errorExcerpt(errorMessageText(error)),
    };
  }
  if (open.length === 0) return undefined;
  return {
    code: "open-blocker",
    message: `The issue is blocked by open ${open.length === 1 ? "issue" : "issues"}: ${open.join(", ")}.`,
  };
}

// A routing input that cannot be read ends the request before any route; the read's own error still propagates.
async function readForRouting<T>(
  read: () => Promise<T>,
  unread: () => Promise<unknown>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    await unread();
    throw error;
  }
}

// The request summary of the admitted route: a retry names the run it follows, any other route only its name
// (`fallback` when no route was chosen).
function requestSummaryOf(
  requestRoute: RouteDecision | undefined,
  savedRecord: SavedRecord | undefined,
  taskId: string | undefined,
  fallback: string,
) {
  if (requestRoute?.route !== "retry" || !savedRecord)
    return { route: requestRoute?.route ?? fallback };
  return {
    route: "retry",
    runId: executionRun(savedRecord, taskId).runId,
    status: savedRecord.status,
    reason: requestRoute.basis,
    runNumber: (savedRecord.runNumber ?? 1) + 1,
  };
}

// Routes a labelled request against its saved record (ADR 0007, ADR 0010). A refusal reports itself and throws.
async function routeSavedRequest({
  repositoryPath,
  issue,
  repo,
  taskId,
  savedRecord,
  stateDirectory,
  fetchIssueTask,
  unreadTask,
  setRequestSummary,
  reportRefusal,
}: {
  repositoryPath: string;
  issue: number;
  repo: string;
  taskId: string;
  savedRecord: SavedRecord;
  stateDirectory: string;
  fetchIssueTask: () => ReturnType<typeof taskFromIssue>;
  unreadTask: () => Promise<unknown>;
  setRequestSummary: (facts: unknown) => void;
  reportRefusal: ReportRefusal;
}) {
  // The trusted request: `--issue` and the repository resolved from the checkout, never the saved record.
  const trusted = {
    repo,
    issue,
    sourcePath: realpathSync(resolve(repositoryPath)),
  };
  let requestRoute = routeImplementRequest(savedRecord, { trusted });
  let routedTask: Awaited<ReturnType<typeof taskFromIssue>> | undefined;
  if (needsCurrentTask(requestRoute)) {
    setRequestSummary(ROUTING_INPUT_UNAVAILABLE);
    routedTask = await readForRouting(async () => {
      const current = await fetchIssueTask();
      current.input.head = resolveMainTip({
        repositoryPath: resolve(repositoryPath),
      });
      return current;
    }, unreadTask);
    requestRoute = routeImplementRequest(savedRecord, {
      task: routedTask,
      trusted,
    });
  }
  if (requestRoute.route === "refuse") {
    setRequestSummary(requestRoute);
    await reportRefusal({
      code: requestRoute.code,
      message: requestRoute.message,
      taskId,
      runId: savedRecord ? executionRun(savedRecord, taskId).runId : null,
      issue,
      stateDirectory,
    });
    throw new Error(requestRoute.message);
  }
  return { requestRoute, routedTask };
}

// The closed facts a routed request's summary shows until its route is known; an error still propagates to the CLI.
function summarizeUnrouted(
  options: RunOptions,
  setRequestSummary: (facts: unknown) => void,
  facts: { route: string; code: string },
) {
  if (options.routeSavedState) setRequestSummary(facts);
}

// Mutates `options` (`branch`); returning an immutable result instead is design debt.
// Six non-null assertions, each a link the types cannot express across separate values (a
// runtime guard would be new behaviour): `resolvedRepository!` three times (`--recover-publication` and
// `--route-saved-state` both require `--issue`, which sets `resolvedRepository`: validateRunOptions,
// validateRouteFlagUsage; the issue fetch runs only under `--issue`), `recoveryTaskId!` twice for a routed request
// (`--route-saved-state` sets it), and `options.task!` (a run with no prebuilt `request` and no `--issue` has `--task`:
// validateRunOptions refuses it otherwise).
export async function admitRun(
  options: RunOptions,
  request: { task: AdmittedTask } | undefined,
  {
    fetchIssue,
    fetchOpenBlockers,
    setRequestSummary,
    summarizeInActions,
    reportRefusal,
  }: {
    fetchIssue: (repo: string, issue: number) => Promise<unknown>;
    fetchOpenBlockers: FetchOpenBlockers;
    setRequestSummary: (facts: unknown) => void;
    summarizeInActions: boolean;
    reportRefusal: ReportRefusal;
  },
): Promise<Admission> {
  summarizeUnrouted(options, setRequestSummary, ROUTING_INPUT_UNAVAILABLE);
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
  summarizeUnrouted(options, setRequestSummary, UNAVAILABLE_RECORD);
  // Nothing retries a label request whose routing input cannot be read, so it leaves the code's label and no comment
  // (ADR 0009).
  const unread = (code: string) => async () => {
    if (options.routeSavedState)
      await reportRefusal({
        code,
        comment: false,
        taskId: recoveryTaskId!,
        runId: null,
        issue: options.issue,
        stateDirectory,
      });
  };
  const savedRecord = recoveryTaskId
    ? await readForRouting(
        () => readSavedState(stateDirectory, recoveryTaskId),
        unread("unavailable-record"),
      )
    : undefined;
  const fetchIssueTask = () =>
    taskFromIssue(
      {
        repo: resolvedRepository!,
        issue: options.issue,
        noWriters: options.noWriters,
      },
      {
        fetchIssue,
        // One folder per task beside the state, outside every worktree and the runtime and evidence directories.
        inputsDirectory: (id) => inputsDirectoryOf(stateDirectory, id),
      },
    );
  const { requestRoute, routedTask } = options.routeSavedState
    ? await routeSavedRequest({
        repositoryPath: options.repositoryPath,
        issue: options.issue,
        repo: resolvedRepository!,
        taskId: recoveryTaskId!,
        savedRecord,
        stateDirectory,
        fetchIssueTask,
        unreadTask: unread("routing-input-unavailable"),
        setRequestSummary,
        reportRefusal,
      })
    : {};
  setRequestSummary(
    requestSummaryOf(
      requestRoute,
      savedRecord,
      recoveryTaskId,
      options.recoverPublication ? "recover-publication" : "first",
    ),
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
        });
      throw new Error(problem);
    }
  }
  const resumePublication = Boolean(savedPublication);
  if (
    savedPublication &&
    (options.runner !== "sandcastle" ||
      savedPublication.executionConfig?.runner !== "sandcastle")
  )
    throw new Error(
      "Publication recovery requires the Sandcastle runner and the saved check commands",
    );
  const suppliedTask = request
    ? request.task
    : savedPublication
      ? {
          id: savedPublication.taskId,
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
  // Every implement run reads its issue's blockers, a retry included (a retry is a new run, ADR 0010). Publication
  // recovery only publishes work that already passed admission, and a review has no issue to implement.
  // `resolvedRepository` is set exactly when `--issue` is, so the second check only narrows it.
  if (
    options.issue !== undefined &&
    resolvedRepository !== undefined &&
    !request &&
    !savedPublication &&
    options.reviewPullRequest === undefined
  ) {
    const blockerRefusal = await blockerRefusalOf(
      fetchOpenBlockers,
      resolvedRepository,
      options.issue,
    );
    if (blockerRefusal) {
      const taskId = issueTaskId(
        resolvedRepository.replaceAll("/", "-"),
        options.issue,
      );
      const { cause, ...facts } = blockerRefusal;
      setRequestSummary({ route: "refuse", code: facts.code });
      if (!options.noWriters)
        await reportRefusal({
          ...facts,
          taskId,
          runId: savedRecord ? executionRun(savedRecord, taskId).runId : null,
          issue: options.issue,
          stateDirectory,
        });
      throw new Error(
        cause ? `${facts.message} Cause: ${cause}` : facts.message,
      );
    }
  }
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
  if (resumePublication)
    return { ...admission, kind: "publication-recovery", task };
  if (task.input.head === undefined)
    throw new Error("Run admission requires a task head");
  const headedTask = {
    ...task,
    input: { ...task.input, head: task.input.head },
  };
  return {
    ...admission,
    kind: "run",
    task: headedTask,
  };
}
