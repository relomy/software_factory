import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireLease, releaseLease } from "./engine.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { issueTaskId, taskFromIssue } from "./issue-task.mjs";
import {
  assertSourceAssociation,
  describeSourceIssue,
  normalizeSourceIssue,
  parseSourceIssueFlag,
  sameSourceIssue,
} from "./activity.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const defaultStatePath = () =>
  join(homedir(), ".local/share/software-factory/coordinator");
const readinessResultLabel = "needs-human";
const readinessRequestLabel = "agent:readiness";

// Runs the engine for a prepared task and resolves to its exit status. Injectable so preparation and dispatch can be
// observed without a model.
function spawnEngine(cliArguments) {
  const execution = spawnSync(process.execPath, cliArguments, {
    cwd: root,
    stdio: "inherit",
  });
  if (execution.error) throw execution.error;
  return execution.status ?? 1;
}

// Only the executing child accepts execution and reports activity. Preparation and dispatch never touch a label or
// create an activity attempt; they only carry the one explicit source issue to the child and refuse a changed one
// before anything is prepared. The readiness `--issue` is that source issue: direct issue execution input. An explicit
// `--source-issue` may only restate it.
const sourceIssueArguments = (source) =>
  source ? ["--source-issue", describeSourceIssue(source)] : [];

function readinessSourceIssue(repository, options) {
  const direct = normalizeSourceIssue({
    repo: repository,
    issue: options.issue,
  });
  if (options.sourceIssue === undefined) return direct;
  const flagged = parseSourceIssueFlag(options.sourceIssue, repository);
  if (!sameSourceIssue(direct, flagged))
    throw new Error(
      `--source-issue ${describeSourceIssue(flagged)} differs from --issue ${describeSourceIssue(direct)} (readiness acts on its own issue; it cannot report on another)`
    );
  return direct;
}

async function savedAssociation(path) {
  try {
    return JSON.parse(await readFile(path, "utf8")).sourceAssociation;
  } catch {
    return undefined;
  }
}

export async function runReadinessCommand(
  args,
  { dispatch = spawnEngine } = {}
) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "Usage: node coordinator/cli.mjs readiness --repo <checkout> --issue <number> --branch <branch> --codex-home <task-owned auth dir> [--source-issue <number|owner/name#number>] [options]\n       node coordinator/cli.mjs readiness publish --repo <checkout> --issue <number> --task-id <id> [options]\n       node coordinator/cli.mjs readiness continue --repo <checkout> --issue <number> --task-id <id> --answer-comment-id <id> --branch <branch> --codex-home <task-owned auth dir> [--parent-request <saved request.json>] [--repin-answer] [--source-issue <number|owner/name#number>] [options]\n"
    );
    return;
  }
  const action = ["publish", "continue"].includes(args[0]) ? args[0] : "run";
  const options = parseArgs(
    action === "run" ? args : args.slice(1),
    action === "publish",
    action === "continue"
  );
  const stateDirectory = resolve(options.stateDir ?? defaultStatePath());
  const repository = repositorySlug(options.repo);
  let issue;
  const capturedTask = await taskFromIssue(
    { repo: repository, issue: options.issue },
    { fetchIssue: async (...args) => (issue = fetchIssue(...args)) }
  );
  const taskId = options.taskId ?? readinessTaskId(repository, options.issue);
  // Publication never reports activity, so only run and continue carry a source issue.
  const suppliedSource =
    action === "publish"
      ? undefined
      : readinessSourceIssue(repository, options);

  if (action === "continue") {
    const result = await continueFromHumanAnswer({
      stateDirectory,
      taskId,
      repository,
      issueNumber: options.issue,
      issue,
      answerCommentId: options.answerCommentId,
      repinAnswer: options.repinAnswer,
      parentRequestPath: options.parentRequest,
      sourceIssue: suppliedSource,
      github: githubClient,
    });
    if (result.duplicate && !result.recoverable) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    const cli = [
      "coordinator/cli.mjs",
      "run",
      "--task",
      result.taskPath,
      "--state-dir",
      stateDirectory,
      "--runner",
      "sandcastle",
      "--repo",
      options.repo,
      "--branch",
      options.branch,
      "--model",
      options.model,
      "--codex-home",
      options.codexHome,
      "--readiness-only",
      "--deadline-minutes",
      String(options.deadlineMinutes),
      ...sourceIssueArguments(result.sourceAssociation),
    ];
    process.exitCode = await dispatch(cli);
    return;
  }

  if (action === "publish") {
    const statePath = join(stateDirectory, `${taskId}.json`);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    if (state.status !== "needs-human" || !state.questions?.length) {
      throw new Error(
        `Task ${taskId} has no completed needs-human questions to publish`
      );
    }
    const publication = await reconcileReadinessPublication({
      stateDirectory,
      taskId,
      repository,
      issueNumber: options.issue,
      issue,
      state,
      github: githubClient,
    });
    process.stdout.write(`${JSON.stringify(publication, null, 2)}\n`);
    return;
  }

  if (issue.state !== "OPEN")
    throw new Error(
      `Expected issue #${options.issue} to remain open; found ${issue.state}`
    );
  const saved = await savedAssociation(join(stateDirectory, `${taskId}.json`));
  assertSourceAssociation({ saved, supplied: suppliedSource, taskId });
  const issueRevision = run("git", ["hash-object", "--stdin"], {
    input: `${issue.title}\n\n${issue.body}`,
  });
  const request = {
    id: taskId,
    title: capturedTask.title,
    request: capturedTask.request,
    input: { head: "", specRevision: issueRevision },
  };
  const requestDirectory = join(stateDirectory, "requests");
  const taskPath = join(requestDirectory, `${taskId}.json`);
  await mkdir(requestDirectory, { recursive: true, mode: 0o700 });
  await chmod(requestDirectory, 0o700);
  try {
    const prior = JSON.parse(await readFile(taskPath, "utf8"));
    if (
      prior.id !== request.id ||
      prior.title !== request.title ||
      prior.request !== request.request ||
      prior.input?.specRevision !== request.input.specRevision
    ) {
      throw new Error(
        `Issue #${options.issue} content changed since the pinned request file; inspect ${taskPath} and create a separately reviewed task identity`
      );
    }
    request.input.head = prior.input.head;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    request.input.head = run(
      "git",
      ["rev-parse", `${options.branch}^{commit}`],
      { cwd: options.repo }
    );
    await writeFile(taskPath, `${JSON.stringify(request, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await chmod(taskPath, 0o600);
  }

  const expectedHead = run("git", ["rev-parse", `${options.branch}^{commit}`], {
    cwd: options.repo,
  });
  if (expectedHead !== request.input.head)
    throw new Error(
      `Pinned app base ${request.input.head} differs from ${options.branch} at ${expectedHead}; use the original base or prepare a new task identity`
    );
  const inputDigest = createHash("sha256")
    .update(`${request.title}\n\n${request.request}`)
    .digest("hex");
  process.stdout.write(
    `Issue ${issue.url}\nTask ${request.id}\nBase ${request.input.head}\nSpec ${request.input.specRevision}\nRequest SHA-256 ${inputDigest}\n`
  );
  const cli = [
    "coordinator/cli.mjs",
    "run",
    "--task",
    taskPath,
    "--state-dir",
    stateDirectory,
    "--runner",
    "sandcastle",
    "--repo",
    options.repo,
    "--branch",
    options.branch,
    "--model",
    options.model,
    "--codex-home",
    options.codexHome,
    "--readiness-only",
    "--deadline-minutes",
    String(options.deadlineMinutes),
    ...(options.retrySetup
      ? [
          "--retry-setup",
          "--intervention",
          "Explicit retry of a proven pre-model readiness setup failure",
        ]
      : []),
    ...sourceIssueArguments(suppliedSource),
  ];
  process.exitCode = await dispatch(cli);
}

export async function reconcileReadinessPublication({
  stateDirectory,
  taskId,
  repository,
  issueNumber,
  issue,
  state,
  github,
}) {
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const lease = await acquireLease(stateDirectory, taskId);
  try {
    return await reconcileReadinessPublicationUnderLease({
      stateDirectory,
      taskId,
      repository,
      issueNumber,
      issue,
      state,
      github,
    });
  } finally {
    await releaseLease(lease, taskId);
  }
}

const MAX_ANSWER_RUNS = 3;

export function answerTaskId(taskId, issueNumber, commentId, digest) {
  const token = createHash("sha256")
    .update(`${taskId}:${issueNumber}:${String(commentId)}:${digest}`)
    .digest("hex")
    .slice(0, 32);
  return `answer-${token}`;
}

export async function continueFromHumanAnswer({
  stateDirectory,
  taskId,
  repository,
  issueNumber,
  issue,
  answerCommentId,
  repinAnswer = false,
  parentRequestPath,
  sourceIssue: suppliedSource,
  github,
}) {
  if (
    typeof answerCommentId !== "string" &&
    typeof answerCommentId !== "number"
  )
    throw new Error("An explicit answer comment ID is required");
  const normalizedCommentId = String(answerCommentId);
  if (!normalizedCommentId || !/^[A-Za-z0-9_-]+$/.test(normalizedCommentId))
    throw new Error("Invalid answer comment ID");
  if (issue.state !== "OPEN" || issue.number !== issueNumber)
    throw new Error(`Expected issue #${issueNumber} to remain open`);
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const lease = await acquireLease(stateDirectory, taskId);
  try {
    const parentPath = join(stateDirectory, `${taskId}.json`);
    const state = JSON.parse(await readFile(parentPath, "utf8"));
    if (
      state.taskId !== taskId ||
      state.status !== "needs-human" ||
      !state.questions?.length
    ) {
      throw new Error(`Task ${taskId} is not waiting for a human answer`);
    }
    // The parent's saved association (or a validated explicit one for a legacy parent) goes to the child; a changed
    // one is refused before the answer is pinned or any child is created.
    assertSourceAssociation({
      saved: state.sourceAssociation,
      supplied: suppliedSource,
      taskId,
    });
    const sourceAssociation = state.sourceAssociation ?? suppliedSource;
    const requestPath =
      parentRequestPath ?? join(stateDirectory, "requests", `${taskId}.json`);
    const pinnedRequest = JSON.parse(await readFile(requestPath, "utf8"));
    const lineage = pinnedRequest.input?.answerLineage ?? {
      rootTaskId: taskId,
      runCount: 0,
    };
    const canonicalRoot = readinessTaskId(repository, issueNumber);
    const legacyRoot = lineage.rootTaskId === taskId;
    const legacyIdentity = taskId !== canonicalRoot && legacyRoot;
    if (lineage.rootTaskId !== canonicalRoot && !legacyRoot)
      throw new Error(
        "Answer continuation task is not linked to this issue's readiness identity"
      );
    if (
      state.answerLineage &&
      state.answerLineage.rootTaskId !== lineage.rootTaskId
    )
      throw new Error("Saved task state has a different answer lineage");
    const questionAttempt = state.history
      ?.filter(
        (entry) =>
          entry.phase === "readiness" &&
          entry.status === "completed" &&
          entry.result?.result === "question"
      )
      .at(-1);
    if (
      !questionAttempt ||
      !sameStrings(questionAttempt.result.questions, state.questions)
    ) {
      throw new Error(
        "The current human question does not match a completed readiness attempt"
      );
    }
    const identity = `${taskId}/readiness-${questionAttempt.attempt}`;
    const marker = `<!-- software-factory-readiness:${identity} -->`;
    const attemptPublicationPath = join(
      stateDirectory,
      `publication-${taskId}-readiness-${questionAttempt.attempt}.json`
    );
    const legacyPublicationPath = join(
      stateDirectory,
      `publication-${taskId}.json`
    );
    const attemptPublication = await readJsonIfExists(attemptPublicationPath);
    const legacyPublication = await readJsonIfExists(legacyPublicationPath);
    const publication =
      attemptPublication ??
      (legacyPublication?.identity === identity ? legacyPublication : null);
    if (
      legacyIdentity &&
      (publication?.taskId !== taskId ||
        publication?.identity !== identity ||
        publication?.repository !== repository ||
        publication?.issueNumber !== issueNumber)
    ) {
      throw new Error(
        "Legacy answer continuation requires a matching published task, repository, and issue record"
      );
    }
    if (publication?.status !== "published" || !publication.comment?.id) {
      throw new Error(
        "The current readiness question has no completed publication record"
      );
    }
    const comments = await github.listComments(repository, issueNumber);
    const questionComment = comments.find(
      (comment) => String(comment.id) === String(publication.comment.id)
    );
    if (!questionComment || !questionComment.body?.includes(marker))
      throw new Error(
        "The published readiness question comment is missing or changed"
      );
    const questionDigest = createHash("sha256")
      .update(questionComment.body)
      .digest("hex");
    const expectedQuestionBody = `${marker}\n### Readiness questions\n\n${state.questions.map((question) => `- ${question}`).join("\n")}\n\nPlease answer these questions before implementation proceeds.`;
    if (
      (publication.comment.bodyDigest &&
        publication.comment.bodyDigest !== questionDigest) ||
      (!publication.comment.bodyDigest &&
        questionComment.body !== expectedQuestionBody)
    ) {
      throw new Error(
        "The published readiness question comment was edited after publication"
      );
    }
    const answer = comments.find(
      (comment) => String(comment.id) === normalizedCommentId
    );
    if (!answer)
      throw new Error(
        `Answer comment ${normalizedCommentId} does not exist on issue #${issueNumber}`
      );
    if (
      String(answer.id) === String(questionComment.id) ||
      /<!--\s*software-factory-readiness:/u.test(answer.body ?? "")
    ) {
      throw new Error(
        "Factory-authored comments cannot be used as human answers"
      );
    }
    const answerCreatedAt = Date.parse(answer.created_at ?? answer.createdAt);
    const questionCreatedAt = Date.parse(
      questionComment.created_at ?? questionComment.createdAt
    );
    if (
      !Number.isFinite(answerCreatedAt) ||
      !Number.isFinite(questionCreatedAt) ||
      answerCreatedAt <= questionCreatedAt
    ) {
      throw new Error(
        "The selected comment predates the current readiness question"
      );
    }
    const answerBody = typeof answer.body === "string" ? answer.body : "";
    if (!answerBody.trim())
      throw new Error("The selected answer comment is empty");

    const sourceIssue = pinnedRequest.input?.sourceIssue ?? {
      repository,
      issueNumber,
      title: pinnedRequest.title,
      body: pinnedRequest.request,
      specRevision: pinnedRequest.input?.specRevision,
    };
    if (
      pinnedRequest.id !== taskId ||
      sourceIssue.repository !== repository ||
      sourceIssue.issueNumber !== issueNumber ||
      sourceIssue.title !== issue.title ||
      sourceIssue.body !== issue.body ||
      (state.inputIdentity?.specRevision &&
        state.inputIdentity.specRevision !== sourceIssue.specRevision)
    ) {
      throw new Error(
        "Issue requirements changed since the parent readiness run; do not reuse its question"
      );
    }

    const digest = createHash("sha256").update(answerBody).digest("hex");
    const pinKey = createHash("sha256")
      .update(normalizedCommentId)
      .digest("hex")
      .slice(0, 24);
    const pinPath = join(stateDirectory, `answer-${taskId}-${pinKey}.json`);
    const priorPin = await readJsonIfExists(pinPath);
    if (priorPin && priorPin.digest !== digest && !repinAnswer) {
      throw new Error(
        "The selected answer was edited since pinning; pass --repin-answer to record and authorize the changed content"
      );
    }
    if (priorPin && priorPin.digest === digest && repinAnswer) {
      throw new Error(
        "The selected answer digest is unchanged; --repin-answer is unnecessary"
      );
    }

    state.answerRuns ??= [];
    const existing = state.answerRuns.find(
      (run) => run.commentId === normalizedCommentId && run.digest === digest
    );
    if (existing) {
      const childState = await readJsonIfExists(
        join(stateDirectory, `${existing.childTaskId}.json`)
      );
      return {
        duplicate: true,
        recoverable: !childState,
        taskId: existing.childTaskId,
        status: childState?.status ?? existing.status,
        sourceAssociation,
        answer: existing,
        taskPath: join(
          stateDirectory,
          "requests",
          `${existing.childTaskId}.json`
        ),
      };
    }
    const lineagePath = join(
      stateDirectory,
      `answer-lineage-${lineage.rootTaskId}.json`
    );
    const lineageRecord = (await readJsonIfExists(lineagePath)) ?? {
      rootTaskId: lineage.rootTaskId,
      repository,
      issueNumber,
      runs: [],
    };
    if (
      lineageRecord.repository !== repository ||
      lineageRecord.issueNumber !== issueNumber
    )
      throw new Error("Saved answer lineage belongs to a different issue");
    const duplicateLineageRun = lineageRecord.runs.find(
      (run) =>
        run.parentTaskId === taskId &&
        run.commentId === normalizedCommentId &&
        run.digest === digest
    );
    if (duplicateLineageRun) {
      if (
        !state.answerRuns.some(
          (run) =>
            run.commentId === normalizedCommentId && run.digest === digest
        )
      ) {
        if (!legacyIdentity) {
          state.answerRuns.push(duplicateLineageRun);
          state.events ??= [];
          state.events.push({
            type: "human-answer-dispatched",
            ...duplicateLineageRun,
            reconciled: true,
          });
          await writePrivateJson(parentPath, state);
        }
      }
      const childState = await readJsonIfExists(
        join(stateDirectory, `${duplicateLineageRun.childTaskId}.json`)
      );
      return {
        duplicate: true,
        recoverable: !childState,
        taskId: duplicateLineageRun.childTaskId,
        status: childState?.status ?? duplicateLineageRun.status,
        sourceAssociation,
        answer: duplicateLineageRun,
        taskPath: join(
          stateDirectory,
          "requests",
          `${duplicateLineageRun.childTaskId}.json`
        ),
      };
    }
    if (lineageRecord.runs.length >= MAX_ANSWER_RUNS)
      throw new Error(
        `The answer-driven run limit (${MAX_ANSWER_RUNS}) has been reached; the task remains needs-human`
      );

    const answerRecord = {
      taskId,
      repository,
      issueNumber,
      commentId: normalizedCommentId,
      url: answer.html_url ?? answer.url ?? null,
      digest,
      body: answerBody,
      question: {
        commentId: String(questionComment.id),
        digest: createHash("sha256").update(questionComment.body).digest("hex"),
        identity,
        attempt: questionAttempt.attempt,
        questions: state.questions,
      },
      pinnedAt: new Date().toISOString(),
      revisions: priorPin
        ? [
            ...(priorPin.revisions ?? []),
            {
              digest: priorPin.digest,
              body: priorPin.body,
              pinnedAt: priorPin.pinnedAt,
            },
          ]
        : [],
    };
    await writePrivateJson(pinPath, answerRecord);

    const childTaskId = answerTaskId(
      taskId,
      issueNumber,
      normalizedCommentId,
      digest
    );
    const taskPath = join(stateDirectory, "requests", `${childTaskId}.json`);
    const runRecord = {
      parentTaskId: taskId,
      commentId: normalizedCommentId,
      digest,
      questionIdentity: identity,
      childTaskId,
      status: "dispatched",
      pinPath: `answer-${taskId}-${pinKey}.json`,
      at: new Date().toISOString(),
    };
    const childTask = {
      id: childTaskId,
      title: pinnedRequest.title,
      request: `${pinnedRequest.request}\n\n## Human answer to readiness question\n\nQuestion attempt: ${identity}\nQuestion(s):\n${state.questions.map((question) => `- ${question}`).join("\n")}\n\nAnswer comment: ${answerRecord.url ?? `#${normalizedCommentId}`}\nAnswer comment ID: ${normalizedCommentId}\nAnswer content SHA-256: ${digest}\n\n< human-answer >\n${answerBody}\n</ human-answer >`,
      input: {
        ...pinnedRequest.input,
        sourceIssue,
        answerLineage: {
          rootTaskId: lineage.rootTaskId,
          runCount: lineageRecord.runs.length + 1,
        },
      },
    };
    try {
      await mkdir(join(stateDirectory, "requests"), {
        recursive: true,
        mode: 0o700,
      });
      await chmod(join(stateDirectory, "requests"), 0o700);
      await writeFile(taskPath, `${JSON.stringify(childTask, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      await chmod(taskPath, 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existingTask = JSON.parse(await readFile(taskPath, "utf8"));
      if (
        existingTask.id !== childTask.id ||
        existingTask.request !== childTask.request ||
        existingTask.input?.head !== childTask.input.head ||
        existingTask.input?.specRevision !== childTask.input.specRevision
      ) {
        throw new Error(
          `Linked answer task ${childTaskId} already exists with different content`
        );
      }
    }
    lineageRecord.runs.push(runRecord);
    await writePrivateJson(lineagePath, lineageRecord);
    if (!legacyIdentity) {
      state.answerRuns.push(runRecord);
      state.events ??= [];
      state.events.push({ type: "human-answer-dispatched", ...runRecord });
      await writePrivateJson(parentPath, state);
    }
    return {
      duplicate: false,
      taskId: childTaskId,
      status: "dispatched",
      sourceAssociation,
      answer: runRecord,
      taskPath,
    };
  } finally {
    await releaseLease(lease, taskId);
  }
}

function sameStrings(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

async function reconcileReadinessPublicationUnderLease({
  stateDirectory,
  taskId,
  repository,
  issueNumber,
  issue,
  state,
  github,
}) {
  const history = state.history.filter(
    (entry) => entry.phase === "readiness" && entry.status === "completed"
  );
  if (!history.length)
    throw new Error(`Task ${taskId} has no completed readiness attempt`);
  const last = history.at(-1);
  const identity = `${taskId}/readiness-${last.attempt}`;
  const marker = `<!-- software-factory-readiness:${identity} -->`;
  const attemptPublicationPath = join(
    stateDirectory,
    `publication-${taskId}-readiness-${last.attempt}.json`
  );
  const legacyPublicationPath = join(
    stateDirectory,
    `publication-${taskId}.json`
  );
  const attemptPublication = await readJsonIfExists(attemptPublicationPath);
  const legacyPublication = await readJsonIfExists(legacyPublicationPath);
  const hasMatchingLegacyPublication = legacyPublication?.identity === identity;
  const publicationPath = attemptPublication
    ? attemptPublicationPath
    : hasMatchingLegacyPublication
      ? legacyPublicationPath
      : attemptPublicationPath;
  const previousPublication =
    attemptPublication ??
    (hasMatchingLegacyPublication ? legacyPublication : null);
  const publication = previousPublication ?? {
    taskId,
    attempt: last.attempt,
    identity,
    repository,
    issueNumber,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  if (
    publication.identity !== identity ||
    publication.repository !== repository ||
    publication.issueNumber !== issueNumber
  ) {
    throw new Error(
      `Publication record identity mismatch at ${publicationPath}`
    );
  }
  const previousQuestionDigest = publication.comment?.bodyDigest;
  const createdResultLabelThisAttempt =
    (await github.ensureLabel?.(repository, readinessResultLabel)) ?? false;
  const resultLabelCreated = Boolean(
    previousPublication?.labels?.resultLabelCreated ||
    createdResultLabelThisAttempt
  );
  publication.labels = {
    resultLabel: readinessResultLabel,
    resultLabelCreated,
    status: "label-available",
  };
  await writePrivateJson(publicationPath, publication);
  const comments = await github.listComments(repository, issueNumber);
  let comment = comments.find((candidate) => candidate.body.includes(marker));
  if (!comment) {
    const body = `${marker}\n### Readiness questions\n\n${state.questions.map((question) => `- ${question}`).join("\n")}\n\nPlease answer these questions before implementation proceeds.`;
    comment = await github.createComment(repository, issueNumber, body);
    const bodyDigest = createHash("sha256").update(comment.body).digest("hex");
    if (previousQuestionDigest && previousQuestionDigest !== bodyDigest)
      throw new Error(
        "The published readiness question comment was edited after publication"
      );
    publication.comment = {
      url: comment.html_url ?? comment.url,
      createdAt: comment.createdAt ?? comment.created_at,
      id: comment.id,
    };
    publication.comment.bodyDigest = bodyDigest;
    publication.status = "comment-posted";
    await writePrivateJson(publicationPath, publication);
  } else {
    const bodyDigest = createHash("sha256").update(comment.body).digest("hex");
    if (previousQuestionDigest && previousQuestionDigest !== bodyDigest)
      throw new Error(
        "The published readiness question comment was edited after publication"
      );
    publication.comment = {
      url: comment.html_url ?? comment.url,
      createdAt: comment.createdAt ?? comment.created_at,
      id: comment.id,
    };
    publication.comment.bodyDigest = bodyDigest;
    publication.status = "comment-reconciled";
    await writePrivateJson(publicationPath, publication);
  }

  const before = await github.getIssue(repository, issueNumber);
  const labelsBefore = before.labels.map(({ name }) => name);
  if (!labelsBefore.includes(readinessResultLabel))
    await github.addLabel(repository, issueNumber, readinessResultLabel);
  const hasRequestLabel = labelsBefore.includes(readinessRequestLabel);
  if (hasRequestLabel)
    await github.removeLabel(repository, issueNumber, readinessRequestLabel);
  const after = await github.getIssue(repository, issueNumber);
  publication.labels = {
    before: labelsBefore,
    resultLabel: readinessResultLabel,
    resultLabelCreated,
    addedResultLabel: !labelsBefore.includes(readinessResultLabel),
    requestLabel: readinessRequestLabel,
    removedRequestLabel: hasRequestLabel,
    final: after.labels.map(({ name }) => name),
  };
  publication.status = "published";
  publication.completedAt = new Date().toISOString();
  await writePrivateJson(publicationPath, publication);
  return publication;
}

function githubClient() {
  throw new Error("githubClient must be used through bound methods");
}
githubClient.listComments = (repo, number) =>
  JSON.parse(
    run("gh", [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repo}/issues/${number}/comments?per_page=100`,
    ])
  ).flat();
githubClient.ensureLabel = (repo, label) => {
  const existing = JSON.parse(
    run("gh", [
      "label",
      "list",
      "--repo",
      repo,
      "--limit",
      "1000",
      "--json",
      "name",
    ])
  );
  if (existing.some(({ name }) => name === label)) return false;
  run("gh", ["label", "create", label, "--repo", repo, "--color", "ededed"]);
  return true;
};
githubClient.createComment = async (repo, number, body) => {
  run("gh", [
    "issue",
    "comment",
    String(number),
    "--repo",
    repo,
    "--body",
    body,
  ]);
  const marker = body.match(/<!-- software-factory-readiness:([^ ]+) -->/)?.[1];
  const comments = await githubClient.listComments(repo, number);
  const comment = comments.find(
    (candidate) =>
      marker &&
      candidate.body.includes(`<!-- software-factory-readiness:${marker} -->`)
  );
  if (!comment)
    throw new Error(
      `GitHub accepted the issue comment but it could not be reconciled by marker ${marker}`
    );
  return {
    id: comment.id,
    url: comment.html_url ?? comment.url,
    created_at: comment.createdAt ?? comment.created_at,
    body: comment.body,
  };
};
githubClient.getIssue = (repo, number) =>
  JSON.parse(
    run("gh", [
      "issue",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "labels",
    ])
  );
githubClient.addLabel = (repo, number, label) =>
  run("gh", [
    "issue",
    "edit",
    String(number),
    "--repo",
    repo,
    "--add-label",
    label,
  ]);
githubClient.removeLabel = (repo, number, label) =>
  run("gh", [
    "issue",
    "edit",
    String(number),
    "--repo",
    repo,
    "--remove-label",
    label,
  ]);

function parseArgs(args, publish = false, continuing = false) {
  const options = {
    deadlineMinutes: 15,
    retrySetup: false,
    repinAnswer: false,
    issue: undefined,
    model: "gpt-6-luna",
  };
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--retry-setup") {
      options.retrySetup = true;
      continue;
    }
    if (option === "--repin-answer") {
      options.repinAnswer = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error(`${option} requires a value`);
    if (option === "--repo") options.repo = resolve(value);
    else if (option === "--issue") options.issue = Number(value);
    else if (option === "--branch") options.branch = value;
    else if (option === "--codex-home") options.codexHome = resolve(value);
    else if (option === "--state-dir") options.stateDir = resolve(value);
    else if (option === "--task-id") options.taskId = value;
    else if (option === "--answer-comment-id") options.answerCommentId = value;
    else if (option === "--parent-request")
      options.parentRequest = resolve(value);
    else if (option === "--model") options.model = value;
    else if (option === "--source-issue") options.sourceIssue = value;
    else if (option === "--deadline-minutes")
      options.deadlineMinutes = Number(value);
    else throw new Error(`Unknown option: ${option}`);
    index += 1;
  }
  if (publish && options.sourceIssue)
    throw new Error(
      "--source-issue does not apply to readiness publish (publication never reports activity)"
    );
  if (
    !options.repo ||
    !Number.isSafeInteger(options.issue) ||
    options.issue < 1
  )
    throw new Error(
      "Usage: node coordinator/cli.mjs readiness [publish|continue] --repo <checkout> --issue <number> [--branch <branch> --codex-home <task-owned auth dir>] [--state-dir <path>] [--task-id <id>]"
    );
  if (options.taskId && !/^[A-Za-z0-9._-]+$/.test(options.taskId))
    throw new Error(
      "--task-id may contain only letters, numbers, dot, underscore, and hyphen"
    );
  if (!publish && (!options.branch || !options.codexHome))
    throw new Error("Readiness execution requires --branch and --codex-home");
  if (continuing && (!options.taskId || !options.answerCommentId))
    throw new Error(
      "readiness continue requires explicit --task-id and --answer-comment-id"
    );
  if (!continuing && options.parentRequest)
    throw new Error("--parent-request is only valid with readiness continue");
  if (
    !Number.isInteger(options.deadlineMinutes) ||
    options.deadlineMinutes < 1 ||
    options.deadlineMinutes > 120
  )
    throw new Error("--deadline-minutes must be an integer from 1 to 120");
  return options;
}

export function readinessTaskId(repository, issueNumber) {
  return issueTaskId(repository, issueNumber, { suffix: "-readiness" });
}

export function repositorySlug(repoPath) {
  const remote = run("git", ["remote", "get-url", "origin"], { cwd: repoPath });
  const match = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
  if (!match)
    throw new Error(
      `Could not infer GitHub owner/repository from origin: ${remote}`
    );
  return match[1];
}

function fetchIssue(repository, number) {
  return JSON.parse(
    run("gh", [
      "issue",
      "view",
      String(number),
      "--repo",
      repository,
      "--json",
      "number,title,body,state,url,labels,comments",
    ])
  );
}

async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writePrivateJson(path, value) {
  await mkdir(resolve(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...options,
    env: gitChildEnv(options.env),
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args[0]} failed with code ${result.status}: ${(result.stderr ?? "").trim()}`
    );
  return result.stdout.trim();
}
