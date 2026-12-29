// The investigation of an Explore run: repository initialization, context loading, the exploration turn and the
// publication of its report. It records the stage it reaches in the progress holder, which the failure handler and
// the finalization read afterwards. Private to `coordinator/explore.ts`.
import { join } from "node:path";
import { dropReviewFields } from "../architecture-review-result.ts";
import { closeExecution, retainExecutionLease } from "../execution-cleanup.ts";
import {
  loadExploreReferences,
  type ReferenceLoadOptions,
} from "../explore-context.ts";
import { selectExplorePrompt } from "../explore-prompt-selection.ts";
import { hostGit } from "../host-git.ts";
import { writePrivate } from "../private-files.ts";
import { selectedModelOptions } from "../model-selection.ts";
import { lockRequestConversation } from "../request-lock.ts";
import { chooseRequestModel, ModelRefusal } from "../request-model.ts";
import { reportRequestRefusal } from "../request-refusal.ts";
import { dropLeadFields, resultShapeError } from "../result-shape.ts";
import {
  discardTaskWorkspace,
  initializeRunRepository,
  requireTaskWorkspacePath,
} from "../run-repository.ts";
import { hostPreparationFailureOf, setupFailureOf } from "../sandbox-setup.ts";
import {
  assertTrustedRequestAuthor,
  readTrusted,
  restAuthor,
  trustPolicyOf,
} from "../trusted-text.ts";
import { fileCandidates } from "./candidate-filing.ts";
import { summarizeIssue } from "../issue-details.ts";
import { validateExploreTarget } from "./github.ts";
import {
  HOST_PREPARATION_NOTE,
  loadExploreSetup,
  setupFailureNote,
  withSetupNote,
  type SetupNote,
} from "./setup.ts";
import {
  addExplorationSession,
  endTiming,
  endExploration,
  startExploration,
} from "./progress.ts";
import type {
  ExploreComment,
  ExploreEvidence,
  ExploreGithub,
  ExploreIssue,
  ExploreOutput,
  ExploreRun,
  ExploreRunRepository,
} from "./progress.ts";

// Conservative input envelope: at most 64 KiB of UTF-8 issue/discussion data,
// leaving room for instructions, repository inspection and output in the model context.
// Never shorten the originating discussion to make it fit.
const CONTEXT_BYTES = 64 * 1024;

interface ExploreTask {
  id: string;
  title: unknown;
  request: unknown;
  input: {
    head: string;
    issue: ExploreIssue;
    comments: ExploreComment[];
    linkedContext?: unknown;
  };
}

type InvestigationRun = Pick<
  ExploreRun,
  | "state"
  | "options"
  | "progress"
  | "directory"
  | "id"
  | "head"
  | "repo"
  | "signal"
  | "bounded"
  | "save"
  | "createGithub"
  | "createPhaseRunner"
  | "activity"
  | "draftDirectory"
  | "evidenceDirectory"
  | "retainExperiments"
  | "renderReport"
>;

// Every Explore run has a new id, so the comment is known by its issue: a repeat does not stack it.
const modelRefusalFacts = (
  { code, message }: ModelRefusal,
  repo: string,
  issue: number,
) => ({
  code,
  message,
  taskId: `explore-issue-${issue}`,
  repo,
  runId: null,
  issue,
});

// The submitted result as the report uses it: its shape checked, the other kind's fields dropped, the setup notes added.
function checkedOutput(
  explored: ExploreOutput & { result: string },
  setupNotes: (SetupNote | undefined)[],
  architectureReview: boolean | undefined,
) {
  const invalid = resultShapeError("exploration", explored, {
    architectureReview,
  });
  if (invalid) throw new Error(invalid);
  if (architectureReview) dropLeadFields(explored);
  else dropReviewFields(explored);
  // Said after the lead fields are dropped, so an architecture review keeps it, and checked again as saved.
  const notes = setupNotes.filter((note) => note !== undefined);
  const output = notes.reduce(withSetupNote, explored);
  const unfit = resultShapeError("exploration", output, { architectureReview });
  if (unfit) throw new Error(unfit);
  return output;
}

// Closes the run's execution before publication. A signal or the deadline that arrived during the confirmed close ends
// the run before publication began: the stage stays, so the failure is not read as a publication whose termination is
// unconfirmed, and the close's outcome alone decides the lease. The failure handler still publishes the finished report
// after the deadline.
async function closeBeforePublication(
  runner: Parameters<typeof closeExecution>[0],
  state: Pick<ExploreRun["state"], "runRepository">,
  signal: AbortSignal,
) {
  await closeExecution(runner, { discard: !state.runRepository });
  signal.throwIfAborted();
}

export async function runExploreInvestigation(run: InvestigationRun) {
  const {
    state,
    options,
    progress,
    directory,
    id,
    head,
    repo,
    signal,
    bounded,
    save,
    createGithub,
    createPhaseRunner,
    activity,
    draftDirectory,
    evidenceDirectory,
    retainExperiments,
    renderReport,
  } = run;
  progress.stage = "repository-initialization";
  await initializeRunRepository({
    sourcePath: options.repositoryPath,
    startingCommit: head,
    runId: id,
    taskId: id,
    taskRef: `refs/heads/${options.branch}`,
    directory: join(directory, "runtime", id),
    git: hostGit,
    record(metadata: ExploreRunRepository) {
      state.runRepository = metadata;
      save();
    },
  });
  options.repositoryPath = state.runRepository!.repositoryPath;
  options.runRepository = state.runRepository;
  state.executionConfig.repositoryPath = options.repositoryPath;
  state.executionConfig.runRepository = options.runRepository;
  save();
  const { setup, note: configNote } = await loadExploreSetup(
    options.repositoryPath,
    head,
  );
  progress.stage = "context-loading";
  progress.github = await bounded(() => createGithub({ repo, signal: signal }));
  state.writerIdentity = progress.github.identity;
  const issue = await bounded(() => progress.github!.getIssue(options.issue));
  validateExploreTarget(issue, options.issue);
  // Only trusted authors' text reaches the model: an issue written by anyone else is refused, and their comments are
  // dropped (the completeness check below still counts every comment GitHub holds).
  const trust = trustPolicyOf(progress.github.identity);
  const source = `issue #${options.issue}`;
  assertTrustedRequestAuthor(source, restAuthor(issue), trust);
  const selection = selectExplorePrompt(issue);
  state.explorePromptNote = selection.note;
  if (selection.prompt === "architecture-review") {
    state.architectureReview = true;
    // Recorded from the start, so a run that ends any other way says the issue is still open.
    state.reviewIssueClosed = false;
  }
  // The author is trusted, so the issue's footer may choose the model. Settled and saved once; a refusal ends the run
  // before the conversation is locked or any runner exists.
  if (options.runner === "sandcastle" && !options.modelSelection) {
    let chosen;
    try {
      chosen = chooseRequestModel(
        options,
        "explore",
        typeof issue.body === "string" ? issue.body : undefined,
      );
    } catch (error) {
      if (error instanceof ModelRefusal)
        await bounded(() =>
          reportRequestRefusal(
            modelRefusalFacts(error, repo, options.issue),
            async () => progress.github,
          ),
        );
      throw error;
    }
    Object.assign(
      options,
      chosen,
      selectedModelOptions(options, chosen.modelSelection),
    );
    state.executionConfig = { ...options, claudeTokenFile: undefined };
    save();
  }
  // The author check has passed: lock the conversation before reading its comments.
  await bounded(() =>
    lockRequestConversation(progress.github!, { number: options.issue }),
  );
  const everyComment = await bounded(() =>
    progress.github!.listComments(options.issue),
  );
  if (
    !Array.isArray(everyComment) ||
    everyComment.some((comment) => typeof comment.body !== "string") ||
    (Number.isInteger(issue.comments) && everyComment.length < issue.comments)
  )
    throw new Error("Complete originating discussion could not be loaded");
  const comments = readTrusted(source, everyComment, trust);
  const task: ExploreTask = {
    id,
    title: issue.title,
    request: issue.body || "(Empty issue body)",
    input: { head, issue, comments },
  };
  // The prompt renders the issue's summary and the body once, so the envelope counts that, not the REST payload.
  const rendered = {
    ...task,
    input: { ...task.input, issue: summarizeIssue(issue) },
  };
  if (Buffer.byteLength(JSON.stringify(rendered), "utf8") > CONTEXT_BYTES)
    throw new Error(
      `Complete originating discussion exceeds Explore's ${CONTEXT_BYTES}-byte context envelope`,
    );
  await loadExploreReferences({
    repo,
    head,
    issue: issue as ReferenceLoadOptions["issue"],
    comments: comments as ReferenceLoadOptions["comments"],
    github: progress.github as ExploreGithub & ReferenceLoadOptions["github"],
    signal,
    bounded,
    context: state.linkedContext as ReferenceLoadOptions["context"],
  });
  task.input.linkedContext = state.linkedContext;
  save();
  writePrivate(
    join(directory, "requests", `${id}.json`),
    JSON.stringify(task, null, 2),
  );
  progress.stage = "execution";
  startExploration(run);
  // Acceptance (lifecycle, association, attempt, policy) then label addition happen once the agent can start real
  // work: from the runner's readiness signal, or just before a runner that has no pre-work of its own.
  let acceptance: Promise<unknown> | undefined;
  const acceptOnce = () => (acceptance ??= activity.accept(state));
  // Setup only: Explore runs no check commands.
  const openRunner = (commands: string[]) =>
    bounded(() =>
      createPhaseRunner(options, task, directory, [], commands, {
        runId: id,
        recordTaskWorkspace(path: string | undefined) {
          state.runRepository!.taskWorkspace = requireTaskWorkspacePath(path);
          save();
        },
      }),
    );
  const explore = async (setupRan: boolean) => {
    const submitted = await runExploration(setupRan);
    // Kept as submitted: the checks below drop fields from it and add notes to it.
    progress.exploration.submittedResult = structuredClone(submitted);
    return submitted;
  };
  const runExploration = (setupRan: boolean) =>
    bounded(() =>
      progress.runner!.run("exploration", {
        setupRan,
        readyForFirstTurn: acceptOnce,
        draftDirectory,
        evidenceDirectory,
        task,
        currentHead: head,
        modelSelection: options.modelSelection,
        startingCommit: head,
        signal: signal,
        captureEvidence: async (evidence: ExploreEvidence) => {
          if (evidence.resolvedModel)
            (state.modelObservations ??= []).push(evidence.resolvedModel);
          if (evidence.modelCommands)
            addExplorationSession(run, evidence.modelCommands);
          const path = join(
            "evidence",
            id,
            `turn-${(state.evidence?.length ?? 0) + 1}.json`,
          );
          const absolutePath = join(directory, path);
          writePrivate(absolutePath, JSON.stringify(evidence, null, 2));
          (state.evidence ??= []).push(path);
          save();
          return { path, absolutePath };
        },
        recordContinuation: async (details: unknown) => {
          (state.continuations ??= []).push(details);
          save();
        },
        recordSourceGitNotes: async (details: unknown) => {
          (state.sourceGitNotes ??= []).push(details);
          save();
        },
      }),
    );
  // Setup runs in the runner's open, before any model turn. When it, or the host's preparation for it, fails, the run
  // does not: it reads on in a workspace that was not prepared, and says so. An abort or interrupt still ends it.
  const exploreWithSetupFallback = async () => {
    try {
      progress.runner = await openRunner(setup);
      if (!progress.runner.reportsReadiness) await acceptOnce();
      return { output: await explore(setup.length > 0) };
    } catch (error) {
      // Only a failed setup command or a host that could not prepare its inputs degrades; a failed sandbox probe, an
      // auth preflight or a model error does not.
      const failure = setupFailureOf(error);
      if (
        signal.aborted ||
        !setup.length ||
        !(failure || hostPreparationFailureOf(error))
      )
        throw error;
      const note = failure ? setupFailureNote(failure) : HOST_PREPARATION_NOTE;
      try {
        await closeExecution(progress.runner, { discard: true });
        // The runner's discard keeps a run repository's workspace, and has no handle when its open failed.
        discardTaskWorkspace(state.runRepository);
      } catch (cleanupError) {
        // The run's own error stays the one reported; the cleanup failure is kept beside it.
        retainExecutionLease(state, cleanupError);
        throw error;
      }
      progress.runner = await openRunner([]);
      if (!progress.runner.reportsReadiness) await acceptOnce();
      return { output: await explore(false), note };
    }
  };
  const { output: explored, note: setupNote } =
    await exploreWithSetupFallback().finally(() => endExploration(run));
  const output = checkedOutput(
    explored,
    [configNote, setupNote],
    state.architectureReview,
  );
  retainExperiments(output);
  state.investigationOutcome = output.result;
  if (output.verdict) state.verdict = output.verdict;
  state.terminationReason = "normal";
  state.history.push({ phase: "exploration", result: output });
  endTiming(state);
  state.report = renderReport(output);
  save();
  await closeBeforePublication(progress.runner, state, signal);
  progress.stage = "publication";
  if (state.report.length > 60_000)
    throw new Error(
      "Explore report exceeds GitHub comment size; saved locally without truncation",
    );
  state.publication = { status: "publishing", attempts: 1 };
  save();
  const comment = await bounded(() =>
    progress.github!.createComment(options.issue, state.report!),
  );
  if (!comment?.id)
    throw new Error(
      "GitHub publication returned no comment identity; publication is unconfirmed",
    );
  state.publication = {
    ...state.publication,
    status: "published",
    comment,
  };
  // Only an architecture review kept its candidates above. The report is published, and saved as such, before the
  // first of them is filed.
  await fileCandidates({
    run: state,
    writer: progress.github.identity!,
    github: progress.github,
    bounded,
    save,
  });
}
