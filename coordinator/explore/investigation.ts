// The investigation of an Explore run: repository initialization, context loading, the exploration turn and the
// publication of its report. It records the stage it reaches in the progress holder, which the failure handler and
// the finalization read afterwards. Private to `coordinator/explore.ts`.
import { join } from "node:path";
import { dropReviewFields } from "../architecture-review-result.ts";
import { closeExecution } from "../execution-cleanup.ts";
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
import {
  dropLeadFields,
  MAX_CHECKS,
  resultShapeError,
} from "../result-shape.ts";
import { initializeRunRepository } from "../run-repository.ts";
import { loadConfig } from "../execution-inputs.ts";
import { FactoryConfigError } from "../factory-config.ts";
import { setupFinding, type SetupFailure } from "../sandbox-setup.ts";
import {
  assertTrustedRequestAuthor,
  readTrusted,
  restAuthor,
  trustPolicyOf,
} from "../trusted-text.ts";
import { fileCandidates } from "./candidate-filing.ts";
import { validateExploreTarget } from "./github.ts";
import type {
  ExploreComment,
  ExploreEvidence,
  ExploreGithub,
  ExploreIssue,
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

// The setup commands of the target's `.factory.json` at the starting revision. A repository without a usable config
// has none, which is how Explore behaved before it ran setup.
async function loadExploreSetup(repositoryPath: string, head: string) {
  try {
    return (await loadConfig(repositoryPath, head)).setup;
  } catch (error) {
    if (error instanceof FactoryConfigError) return [];
    throw error;
  }
}

// The failed setup command an error carries, when it is one.
function setupFailureOf(error: unknown): SetupFailure | undefined {
  return typeof error === "object" && error !== null
    ? (error as { setupFailure?: SetupFailure }).setupFailure
    : undefined;
}

// Said in the report when setup failed: the run read without a prepared workspace.
function noteSetupFailure(
  output: { limitations?: unknown; checksNotRun?: unknown },
  failure: SetupFailure,
) {
  const finding = setupFinding(failure, { withOutput: false });
  output.limitations =
    `${output.limitations ?? ""}\n\nThe target's setup failed (${finding}), so the workspace was not prepared and this run read only: nothing that needs the prepared dependencies was run.`.trim();
  const checks: unknown[] = Array.isArray(output.checksNotRun)
    ? output.checksNotRun
    : [];
  if (checks.length < MAX_CHECKS)
    output.checksNotRun = [
      ...checks,
      {
        kind: "host-command",
        command: failure.command,
        settles:
          "Whether the target's setup succeeds, and any reproduction that needs its prepared dependencies",
        question: "What did the setup failure keep this run from checking?",
      },
    ];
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
  const setup = await loadExploreSetup(options.repositoryPath, head);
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
            {
              code: error.code,
              message: error.message,
              // Every Explore run has a new id, so the comment is known by its issue: a repeat does not stack it.
              taskId: `explore-issue-${options.issue}`,
              runId: null,
              issue: options.issue,
            },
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
  if (Buffer.byteLength(JSON.stringify(task), "utf8") > CONTEXT_BYTES)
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
  // Acceptance (lifecycle, association, attempt, policy) then label addition happen once the agent can start real
  // work: from the runner's readiness signal, or just before a runner that has no pre-work of its own.
  let acceptance: Promise<unknown> | undefined;
  const acceptOnce = () => (acceptance ??= activity.accept(state));
  // Setup only: Explore runs no check commands.
  const openRunner = (commands: string[]) =>
    bounded(() =>
      createPhaseRunner(options, task, directory, [], commands, {
        runId: id,
        recordTaskWorkspace(path: string) {
          state.runRepository!.taskWorkspace = path;
          save();
        },
      }),
    );
  progress.runner = await openRunner(setup);
  if (!progress.runner.reportsReadiness) await acceptOnce();
  const explore = () =>
    bounded(() =>
      progress.runner!.run("exploration", {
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
  let setupFailure: SetupFailure | undefined;
  let output;
  try {
    output = await explore();
  } catch (error) {
    setupFailure = setup.length ? setupFailureOf(error) : undefined;
    if (!setupFailure) throw error;
    // A failed setup does not end the run: it reads on in a workspace that was not prepared.
    await closeExecution(progress.runner);
    progress.runner = await openRunner([]);
    if (!progress.runner.reportsReadiness) await acceptOnce();
    output = await explore();
  }
  const { architectureReview } = state;
  const invalid = resultShapeError("exploration", output, {
    architectureReview,
  });
  if (invalid) throw new Error(invalid);
  if (setupFailure) noteSetupFailure(output, setupFailure);
  if (architectureReview) dropLeadFields(output);
  else dropReviewFields(output);
  retainExperiments(output);
  state.investigationOutcome = output.result;
  state.terminationReason = "normal";
  state.history.push({ phase: "exploration", result: output });
  state.report = renderReport(output, output.result);
  save();
  await closeExecution(progress.runner, { discard: !state.runRepository });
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
    writer: progress.github!.identity!,
    github: progress.github!,
    bounded,
    save,
  });
}
