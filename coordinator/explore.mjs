import { randomUUID } from "node:crypto";
import {
  resolveModelSelection,
  assertModelSelection,
} from "./model-selection.mjs";
import { join, resolve } from "node:path";
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { closeExecution, retainExecutionLease } from "./execution-cleanup.mjs";
import { defaultStateDirectory } from "./engine.mjs";
import { acquireLease, releaseLease } from "./lease.mjs";
import {
  ensurePrivateDirectory,
  writePrivate,
  makeTreePrivate,
} from "./private-files.mjs";
import {
  hostGit,
  hostGitPassthroughStderr,
  repositorySlug,
} from "./host-git.mjs";

import {
  createGhRunner,
  createGhTracker,
  resolveWriterIdentity,
  WRITER_TOKEN_ENV,
} from "./gh.mjs";
import { resultShapeError } from "./result-shape.mjs";
import { createProcessDiagnostics } from "./process-diagnostics.mjs";
import { credentialToken } from "./credential.mjs";
import { initializeRunRepository } from "./run-repository.mjs";
import { admitActivity } from "./activity.mjs";
import { saveRecordAtomically } from "./save-record.mjs";
import {
  loadExploreReferences,
  exploreContextReport,
} from "./explore-context.mjs";

const EXPLORE_SECTIONS = {
  question: "Question and scope",
  reproduction: "Reproduction: expected and observed",
  findings: "Findings and evidence",
  competingExplanations: "Competing explanations",
  solutions: "Potential solutions and regression risks",
  nextAction: "Recommended next action",
  limitations: "Limitations and omitted context",
  conclusion: "Qualified conclusion",
};

function validateExploreTarget(issue, number) {
  if (
    !issue ||
    issue.pull_request ||
    issue.number !== number ||
    (issue.body !== null && typeof issue.body !== "string") ||
    typeof issue.title !== "string"
  )
    throw new Error(
      "Explore target must be an existing issue with readable content"
    );
}

export async function createExploreGithub({
  repo,
  env = process.env,
  gh = createGhRunner(),
  signal,
  strictIdentity = false,
}) {
  const credential = credentialToken(env[WRITER_TOKEN_ENV]);
  // A caller-supplied signal (a label synchronization's own budget) wins over the investigation's.
  const boundedGh = (args, options) =>
    gh(args, { ...options, signal: options?.signal ?? signal });
  const tracker = createGhTracker({ repo, credential, gh: boundedGh });
  let identity = await resolveWriterIdentity({
    credential,
    gh: boundedGh,
    strictIdentity,
  });
  // A transient lookup failure must not leave a successfully posted report
  // unattributed. Resolve before rendering so saved and posted bodies agree.
  if (!identity.login && !strictIdentity) {
    signal?.throwIfAborted();
    identity = await resolveWriterIdentity({
      credential,
      gh: boundedGh,
      strictIdentity,
    });
  }
  if (!identity.login)
    throw new Error("Explore requires an attributable writer identity");
  return {
    identity,
    getIssue: (issue) =>
      boundedGh(["api", `repos/${repo}/issues/${issue}`], {
        operation: "explore issue read",
        ...(credential ? { env: { GH_TOKEN: credential } } : {}),
      }).then(JSON.parse),
    listComments: tracker.listComments,
    async getReference(url) {
      const match =
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues\/(\d+)|blob\/([^/]+)\/(.+))$/u.exec(
          url
        );
      if (!match) throw new Error("Unsupported linked reference");
      const [, target, number, ref, path] = match;
      const read = (endpoint) =>
        boundedGh(["api", endpoint], {
          operation: "explore reference read",
          ...(credential ? { env: { GH_TOKEN: credential } } : {}),
        }).then(JSON.parse);
      if (number) {
        const issue = await read(`repos/${target}/issues/${number}`);
        if (
          issue.pull_request ||
          typeof issue.title !== "string" ||
          (issue.body !== null && typeof issue.body !== "string")
        )
          throw new Error("Unreadable linked issue");
        const comments = await createGhTracker({
          repo: target,
          credential,
          gh: boundedGh,
        }).listComments(Number(number));
        if (
          !Array.isArray(comments) ||
          comments.some((comment) => typeof comment.body !== "string") ||
          (Number.isInteger(issue.comments) && comments.length < issue.comments)
        )
          throw new Error("Incomplete linked discussion");
        return { issue, comments };
      }
      const doc = await read(
        `repos/${target}/contents/${path}?ref=${encodeURIComponent(decodeURIComponent(ref))}`
      );
      if (doc.encoding !== "base64" || typeof doc.content !== "string")
        throw new Error("Unreadable linked document");
      const data = Buffer.from(doc.content, "base64");
      if (
        data.includes(0) ||
        (Number.isInteger(doc.size) && data.length !== doc.size)
      )
        throw new Error("Incomplete or binary linked document");
      return {
        content: new TextDecoder("utf-8", { fatal: true }).decode(data),
        revision: doc.sha,
      };
    },
    createComment: tracker.createComment,
    // Issue activity labels: the same writer credential, never created or deleted beyond the one named label.
    readIssueLabels: tracker.readIssueLabels,
    addIssueLabel: tracker.addIssueLabel,
    removeIssueLabel: tracker.removeIssueLabel,
  };
}

// Conservative input envelope: at most 64 KiB of UTF-8 issue/discussion data,
// leaving room for instructions, repository inspection and output in the model context.
// Never shorten the originating discussion to make it fit.
const CONTEXT_BYTES = 64 * 1024;

export async function runExploreCommand(
  args,
  {
    createPhaseRunner,
    hostAccess,
    createExploreGithub: createGithub = createExploreGithub,
    // The persistence for the accepted record, label diagnostics and the final-end save: one atomic file replace.
    saveRecord = saveRecordAtomically,
    canonicalDirectory = defaultStateDirectory(),
  }
) {
  const publishing = args[0] === "publish";
  if (publishing) args = args.slice(1);
  const options = { runner: "sandcastle", deadlineMinutes: 30 };
  const names = {
    "--repo": "repositoryPath",
    "--issue": "issue",
    "--runner": "runner",
    "--model": "model",
    "--provider": "provider",
    "--codex-home": "codexHome",
    "--claude-token-file": "claudeTokenFile",
    "--state-dir": "stateDir",
    "--deadline-minutes": "deadlineMinutes",
    ...(!publishing ? { "--starting-commit": "startingCommit" } : {}),
    ...(publishing ? { "--run-id": "runId" } : {}),
  };
  for (let i = 0; i < args.length; i += 2) {
    if (!names[args[i]]) throw new Error(`Unknown Explore option: ${args[i]}`);
    if (!args[i + 1] || args[i + 1].startsWith("--"))
      throw new Error(`${args[i]} requires a value`);
    options[names[args[i]]] = args[i + 1];
  }
  options.issue = Number(options.issue);
  options.deadlineMinutes = Number(options.deadlineMinutes);
  if (
    !options.repositoryPath ||
    !Number.isInteger(options.issue) ||
    options.issue < 1
  )
    throw new Error("Explore requires --repo <checkout> and --issue <number>");
  if (
    !Number.isInteger(options.deadlineMinutes) ||
    options.deadlineMinutes < 1 ||
    options.deadlineMinutes > 120
  )
    throw new Error("--deadline-minutes must be an integer from 1 to 120");
  if (!["sandcastle", "fixture"].includes(options.runner))
    throw new Error(`Unknown runner: ${options.runner}`);
  if (
    !publishing &&
    options.runner === "sandcastle" &&
    (!options.model || (options.provider !== "claude" && !options.codexHome))
  )
    throw new Error(
      options.provider === "claude"
        ? "Claude Explore requires an explicit --model"
        : "Sandcastle Explore requires --model and --codex-home"
    );
  options.repositoryPath = resolve(options.repositoryPath);
  const repo = repositorySlug(options.repositoryPath);
  if (publishing) return publishExploreRun(options, repo, createGithub);
  options.modelSelection = resolveModelSelection(options);
  if (options.modelSelection) assertModelSelection(options.modelSelection);
  const head =
    options.startingCommit ??
    hostGitPassthroughStderr(options.repositoryPath, "rev-parse", "HEAD");
  const id = `explore-${randomUUID()}`;
  options.branch = `factory/${id}`;
  options.exploration = true;
  const directory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  ensurePrivateDirectory(directory);
  const lease = await acquireLease(directory, id);
  let lifecycle;
  let state;
  // The whole acquired region releases the lease, including fallible diagnostics, directory and state setup.
  try {
    const statePath = join(directory, `${id}.json`);
    // Issue activity is decided under the lease, before anything is saved: an unsafe managed admission is refused.
    let activityGithub;
    const activity = await admitActivity({
      activity: {
        // Explore's saved repository and issue are its explicit source association.
        source: { repo, issue: options.issue },
        ...(options.runner === "fixture" ? { skipReason: "fixture" } : {}),
        createTracker: async () =>
          (activityGithub ??= await createGithub({ repo })),
        canonicalDirectory,
        warn: (message) => console.error(message),
      },
      stateDirectory: directory,
      taskId: id,
      statePath,
      persist: (path, record) =>
        saveRecord(path, `${JSON.stringify(record, null, 2)}\n`),
    });
    lifecycle = createProcessDiagnostics({
      diagnosticsDirectory: join(directory, "diagnostics", id),
      taskId: id,
      runId: id,
    });
    lifecycle.record("run-started", { kind: "explore", startingCommit: head });
    state = {
      taskId: id,
      runId: id,
      kind: "explore",
      repo,
      issue: options.issue,
      startingCommit: head,
      executionConfig: { ...options, claudeTokenFile: undefined },
      investigationOutcome: null,
      terminationReason: null,
      publication: { status: "not-published" },
      history: [],
      linkedContext: {
        scope:
          "Only explicit first-hop references in the complete originating discussion are selected, in appearance order: at most 20 candidates, 5 read attempts, 8 KiB per reference and 24 KiB total. Links inside references are not followed. Unsupported, inaccessible and over-budget references may contain material evidence; conclusions remain limited by these omissions.",
        references: [],
        additionalOmissions: 0,
      },
    };
    const save = () =>
      writePrivate(
        join(directory, `${id}.json`),
        `${JSON.stringify(state, null, 2)}\n`
      );
    // Individual immutable milestone files survive interruption and sandbox disposal.
    // Ignore incomplete/invalid/newer drafts rather than losing the last usable one.
    const draftDirectory = join(directory, "runtime", id, "explore-drafts");
    ensurePrivateDirectory(draftDirectory);
    state.draftDirectory = draftDirectory;
    const evidenceDirectory = join(
      directory,
      "runtime",
      id,
      "explore-evidence"
    );
    ensurePrivateDirectory(evidenceDirectory);
    state.evidenceDirectory = evidenceDirectory;
    const retainExperiments = (output) => {
      output.unavailableArtifacts = [
        ...new Set(
          output.experiments.flatMap((experiment) => experiment.artifacts)
        ),
      ].filter((name) => {
        const parts = name.split("/");
        if (
          parts.some((part) => !part || part === "." || part === "..") ||
          name.includes("\\")
        )
          return true;
        try {
          let path = evidenceDirectory;
          if (!lstatSync(path).isDirectory()) return true;
          for (const [index, part] of parts.entries()) {
            path = join(path, part);
            const entry = lstatSync(path);
            if (
              index === parts.length - 1
                ? !entry.isFile()
                : !entry.isDirectory()
            )
              return true;
          }
          return false;
        } catch {
          return true;
        }
      });
      state.experimentalEvidence = join(
        directory,
        "evidence",
        id,
        "experiments.json"
      );
      writePrivate(
        state.experimentalEvidence,
        JSON.stringify(
          {
            startingCommit: head,
            baseline: output.baseline,
            experiments: output.experiments,
            missingEvidence: output.missingEvidence,
            unavailableArtifacts: output.unavailableArtifacts,
          },
          null,
          2
        )
      );
      return output;
    };
    const renderReport = (output, heading) =>
      `<!-- software-factory-explore:${id} -->\n## Explore: ${heading}\n\nRun: ${id}\nStarting revision: ${head}\nWriter: ${JSON.stringify(state.writerIdentity)}\n\n` +
      (options.modelSelection
        ? `Requested model: ${options.modelSelection.provider} / ${options.modelSelection.model}\nResolved model observations: ${JSON.stringify(state.modelObservations?.length ? state.modelObservations : "unknown")}\n\n`
        : "") +
      Object.entries(EXPLORE_SECTIONS)
        .map(
          ([key, title]) =>
            `### ${title}\n\n${output[key]}${key === "conclusion" ? `\n\nEvidence qualification: ${output.missingEvidence}${output.unavailableArtifacts?.length ? `\n\nMissing or unavailable material artifacts: ${output.unavailableArtifacts.join(", ")}. Conclusions relying on these artifacts remain unverified; inline observations alone are retained.` : ""}` : ""}`
        )
        .join("\n\n") +
      `\n\n### Baseline and experimental observations\n\n${output.baseline}\n\nTemporary changes are disposable investigation work, not a delivered fix.\n\n` +
      (output.experiments.length
        ? output.experiments
            .map(
              (experiment) =>
                `#### ${experiment.name}\n\nCondition: ${experiment.condition}\n\nCommands:\n\n\`\`\`text\n${experiment.commands}\n\`\`\`\n\nChanges and relevant snippets (including reverted changes):\n\n\`\`\`diff\n${experiment.changes}\n\`\`\`\n\nExpected: ${experiment.expected}\n\nObserved: ${experiment.observed}\n\nSupplementary private artifacts: ${experiment.artifacts.join(", ") || "None"}`
            )
            .join("\n\n")
        : "No material modified conditions were tested.") +
      exploreContextReport(state.linkedContext);
    const renderDeadlineReport = (draft) =>
      draft
        ? renderReport(draft, "PARTIAL — deadline-terminated")
        : `<!-- software-factory-explore:${id} -->\n## Explore: failure — deadline-terminated\n\nRun: ${id}\nStarting revision: ${head}\nWriter: ${JSON.stringify(state.writerIdentity)}\n\nNo usable partial report was saved before the overall deadline. Investigation stopped; no findings or conclusion are established.` +
          exploreContextReport(state.linkedContext);
    let runner;
    let github;
    let stage = "context-loading";
    const controller = new AbortController();
    const signal = hostAccess
      ? AbortSignal.any([controller.signal, hostAccess.signal])
      : controller.signal;
    let deadlineExpired = false;
    const deadline = setTimeout(() => {
      deadlineExpired = true;
      controller.abort(new Error("Explore exceeded its overall deadline"));
    }, options.deadlineMinutes * 60_000);
    const onInterrupt = () =>
      controller.abort(new Error("Explore interrupted"));
    process.once("SIGINT", onInterrupt);
    process.once("SIGTERM", onInterrupt);
    const bounded = async (operation) => {
      signal.throwIfAborted();
      let abort;
      const interrupted = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      try {
        return await Promise.race([
          Promise.resolve().then(operation),
          interrupted,
        ]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };
    try {
      stage = "repository-initialization";
      await initializeRunRepository({
        sourcePath: options.repositoryPath,
        startingCommit: head,
        runId: id,
        taskId: id,
        taskRef: `refs/heads/${options.branch}`,
        directory: join(directory, "runtime", id),
        git: hostGit,
        record(metadata) {
          state.runRepository = metadata;
          save();
        },
      });
      options.repositoryPath = state.runRepository.repositoryPath;
      options.runRepository = state.runRepository;
      state.executionConfig.repositoryPath = options.repositoryPath;
      state.executionConfig.runRepository = options.runRepository;
      save();
      stage = "context-loading";
      github = await bounded(() => createGithub({ repo, signal: signal }));
      state.writerIdentity = github.identity;
      const issue = await bounded(() => github.getIssue(options.issue));
      validateExploreTarget(issue, options.issue);
      const comments = await bounded(() => github.listComments(options.issue));
      if (
        !Array.isArray(comments) ||
        comments.some((comment) => typeof comment.body !== "string") ||
        (Number.isInteger(issue.comments) && comments.length < issue.comments)
      )
        throw new Error("Complete originating discussion could not be loaded");
      const task = {
        id,
        title: issue.title,
        request: issue.body || "(Empty issue body)",
        input: { head, issue, comments },
      };
      if (Buffer.byteLength(JSON.stringify(task), "utf8") > CONTEXT_BYTES)
        throw new Error(
          `Complete originating discussion exceeds Explore's ${CONTEXT_BYTES}-byte context envelope`
        );
      await loadExploreReferences({
        repo,
        head,
        issue,
        comments,
        github,
        bounded,
        context: state.linkedContext,
      });
      task.input.linkedContext = state.linkedContext;
      save();
      writePrivate(
        join(directory, "requests", `${id}.json`),
        JSON.stringify(task, null, 2)
      );
      stage = "execution";
      // Acceptance (lifecycle, association, attempt, policy) then label addition happen once the agent can start real
      // work: from the runner's readiness signal, or just before a runner that has no pre-work of its own.
      let acceptance;
      const acceptOnce = () => (acceptance ??= activity.accept(state));
      runner = await bounded(() =>
        createPhaseRunner(options, task, directory, [], [], {
          runId: id,
          recordTaskWorkspace(path) {
            state.runRepository.taskWorkspace = path;
            save();
          },
        })
      );
      if (!runner.reportsReadiness) await acceptOnce();
      const output = await bounded(() =>
        runner.run("exploration", {
          readyForFirstTurn: acceptOnce,
          draftDirectory,
          evidenceDirectory,
          task,
          currentHead: head,
          modelSelection: options.modelSelection,
          startingCommit: head,
          signal: signal,
          captureEvidence: async (evidence) => {
            if (evidence.resolvedModel)
              (state.modelObservations ??= []).push(evidence.resolvedModel);
            const path = join(
              "evidence",
              id,
              `turn-${(state.evidence?.length ?? 0) + 1}.json`
            );
            const absolutePath = join(directory, path);
            writePrivate(absolutePath, JSON.stringify(evidence, null, 2));
            (state.evidence ??= []).push(path);
            save();
            return { path, absolutePath };
          },
          recordContinuation: async (details) => {
            (state.continuations ??= []).push(details);
            save();
          },
          recordSourceGitNotes: async (details) => {
            (state.sourceGitNotes ??= []).push(details);
            save();
          },
        })
      );
      const invalid = resultShapeError("exploration", output);
      if (invalid) throw new Error(invalid);
      retainExperiments(output);
      state.investigationOutcome = output.result;
      state.terminationReason = "normal";
      state.history.push({ phase: "exploration", result: output });
      state.report = renderReport(output, output.result);
      save();
      await closeExecution(runner, { discard: !state.runRepository });
      stage = "publication";
      if (state.report.length > 60_000)
        throw new Error(
          "Explore report exceeds GitHub comment size; saved locally without truncation"
        );
      state.publication = { status: "publishing", attempts: 1 };
      save();
      const comment = await bounded(() =>
        github.createComment(options.issue, state.report)
      );
      if (!comment?.id)
        throw new Error(
          "GitHub publication returned no comment identity; publication is unconfirmed"
        );
      state.publication = {
        ...state.publication,
        status: "published",
        comment,
      };
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
      if (stage === "publication")
        state.publication = {
          ...state.publication,
          status: "failed",
          error: state.error,
        };
      else state.terminationReason = `${stage}-failure`;
      if (signal.aborted)
        state.terminationReason = deadlineExpired ? "deadline" : "interrupted";
      if (signal.aborted && stage === "publication") {
        retainExecutionLease(
          lease,
          new Error("Publication aborted; termination is unconfirmed")
        );
        state.cleanupError = lease.cleanupError;
      }
      if (deadlineExpired && stage !== "publication") {
        let deadlineDraft;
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
              const draft = JSON.parse(readFileSync(path, "utf8"));
              if (resultShapeError("exploration", draft)) continue;
              retainExperiments(draft);
              const report = renderReport(
                draft,
                "PARTIAL — deadline-terminated"
              );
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
        state.report = renderDeadlineReport(deadlineDraft);
        save();
        try {
          await closeExecution(runner, { discard: !state.runRepository });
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
              new Error("Deadline report publication timed out")
            ),
          30_000
        );
        let abort;
        try {
          const interrupted = new Promise((_, reject) => {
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
                options.issue
              );
              publicationController.signal.throwIfAborted();
              state.writerIdentity = publisher.identity;
              state.report = renderDeadlineReport(deadlineDraft);
              state.publication = { status: "publishing", attempts: 1 };
              save();
              return publisher.createComment(options.issue, state.report);
            })(),
            interrupted,
          ]);
          if (!comment?.id)
            // oxlint-disable-next-line eslint/preserve-caught-error -- Missing publication identity is a new failure, independent of the outer investigation error.
            throw new Error(
              "GitHub publication returned no comment identity; publication is unconfirmed"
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
              new Error(
                "Deadline publication aborted; termination is unconfirmed"
              )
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
    } finally {
      clearTimeout(deadline);
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onInterrupt);
      try {
        await closeExecution(runner, { discard: !state.runRepository });
      } catch (error) {
        state.cleanupError = String(error);
        retainExecutionLease(lease, error);
        if (state.terminationReason === "normal")
          state.terminationReason = "execution-failure";
      }
      try {
        if (state.runRepository?.status === "initialized") {
          try {
            state.runRepository.currentHead = hostGitPassthroughStderr(
              state.runRepository.repositoryPath,
              "rev-parse",
              state.runRepository.taskRef
            );
          } catch (error) {
            state.repositoryError = `Cannot record retained run head: ${error.message}`;
            if (state.terminationReason === "normal")
              state.terminationReason = "execution-failure";
          }
        }
        // Never follow a replaced root into a tree outside the retained artifacts.
        if (
          lstatSync(evidenceDirectory, { throwIfNoEntry: false })?.isDirectory()
        )
          await makeTreePrivate(evidenceDirectory);
        // Cleanup and head capture are done: save the final outcome with its correlated end fact in one atomic
        // replace. A failed save throws before the removal below, which then never runs.
        state.finalEndedAt = new Date().toISOString();
        await saveRecord(statePath, `${JSON.stringify(state, null, 2)}\n`);
      } catch (error) {
        // An unsaved end fact must not be left where a later save could make it a claim.
        delete state.finalEndedAt;
        // oxlint-disable-next-line eslint/no-unsafe-finally -- A failed final-state save must override success and prevent activity-label removal.
        throw error;
      }
      // Still under the lease: end the label from the saved final-end evidence (contained; never throws).
      await activity.finalize();
    }
  } finally {
    await releaseLease(lease, id);
  }
  const exitCode =
    state.terminationReason === "normal" &&
    state.publication.status === "published"
      ? 0
      : 1;
  lifecycle.record("run-ended", {
    exitCode,
    investigationOutcome: state.investigationOutcome,
    terminationReason: state.terminationReason,
    publicationStatus: state.publication.status,
  });
  console.log(
    JSON.stringify(
      { ...state, statePath: join(directory, `${id}.json`), exitCode },
      null,
      2
    )
  );
  return exitCode;
}

async function publishExploreRun(options, repo, createGithub) {
  if (!/^explore-[a-f0-9-]+$/u.test(options.runId ?? ""))
    throw new Error("explore publish requires --run-id <saved Explore run>");
  const directory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  const lease = await acquireLease(directory, options.runId);
  const statePath = join(directory, `${options.runId}.json`);
  let state;
  const save = () =>
    writePrivate(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Explore publication timed out")),
    30_000
  );
  let abort;
  try {
    state = JSON.parse(readFileSync(statePath, "utf8"));
    if (state.cleanupError)
      throw new Error(
        "Previous execution termination is unconfirmed; verify all children stopped before publication recovery"
      );
    resolveModelSelection(
      { ...options, runner: state.executionConfig?.runner ?? "sandcastle" },
      {
        saved: state.executionConfig,
        recovery: true,
      }
    );
    if (
      state.kind !== "explore" ||
      state.runId !== options.runId ||
      state.taskId !== options.runId ||
      state.repo !== repo ||
      state.issue !== options.issue
    )
      throw new Error(
        "Saved Explore run does not match the requested repository, issue and run identity"
      );
    if (
      typeof state.report !== "string" ||
      !state.report.startsWith(
        `<!-- software-factory-explore:${state.runId} -->\n`
      ) ||
      state.report.length > 60_000 ||
      !["explicit-credential", "gh-fallback"].includes(
        state.writerIdentity?.mode
      ) ||
      ![
        "not-published",
        "publishing",
        "failed",
        "conflict",
        "published",
      ].includes(state.publication?.status)
    )
      throw new Error(
        "Saved Explore run has no usable report, publication status or writer identity"
      );
    try {
      await Promise.race([
        (async () => {
          const github = await createGithub({
            repo,
            signal: controller.signal,
          });
          const marker = `<!-- software-factory-explore:${state.runId} -->`;
          const comments = await github.listComments(state.issue);
          controller.signal.throwIfAborted();
          if (
            !Array.isArray(comments) ||
            comments.some((comment) => typeof comment.body !== "string")
          )
            throw new Error(
              "Complete publication discussion could not be loaded"
            );
          const matches = comments.filter((comment) =>
            comment.body?.includes(marker)
          );
          const previousId = state.publication.comment?.id;
          const existing = previousId
            ? comments.find(
                (comment) => String(comment.id) === String(previousId)
              )
            : matches[0];
          if (
            matches.length > 1 ||
            (previousId && !existing) ||
            (existing &&
              (existing.body !== state.report ||
                (matches[0] && String(matches[0].id) !== String(existing.id))))
          ) {
            const error = new Error(
              "Explore publication conflict: comment was edited, removed or its run marker changed/duplicated"
            );
            error.code = "EXPLORE_PUBLICATION_CONFLICT";
            throw error;
          }
          if (
            !existing &&
            (github.identity?.mode !== state.writerIdentity.mode ||
              github.identity?.login !== state.writerIdentity.login)
          )
            throw new Error(
              "Explore publication writer identity changed; restore the saved writer identity before retrying"
            );
          if (!existing) {
            validateExploreTarget(
              await github.getIssue(state.issue),
              state.issue
            );
            controller.signal.throwIfAborted();
            state.publication = {
              ...state.publication,
              status: "publishing",
              attempts: (state.publication.attempts ?? 0) + 1,
            };
            save();
          }
          const comment =
            existing ?? (await github.createComment(state.issue, state.report));
          controller.signal.throwIfAborted();
          if (!comment?.id)
            throw new Error(
              "GitHub publication returned no comment identity; publication is unconfirmed"
            );
          const { error: _previousError, ...publication } = state.publication;
          state.publication = { ...publication, status: "published", comment };
        })(),
        new Promise((_, reject) => {
          abort = () => reject(controller.signal.reason);
          controller.signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
    } catch (error) {
      if (controller.signal.aborted) {
        retainExecutionLease(
          lease,
          new Error("Publication aborted; termination is unconfirmed")
        );
        state.cleanupError = lease.cleanupError;
      }
      state.publication = {
        ...state.publication,
        status:
          error?.code === "EXPLORE_PUBLICATION_CONFLICT"
            ? "conflict"
            : "failed",
        error: String(error),
      };
    }
    save();
    const exitCode =
      state.terminationReason === "normal" &&
      state.publication.status === "published"
        ? 0
        : 1;
    console.log(JSON.stringify({ ...state, statePath, exitCode }, null, 2));
    return exitCode;
  } finally {
    clearTimeout(timer);
    if (abort) controller.signal.removeEventListener("abort", abort);
    await releaseLease(lease, options.runId);
  }
}
