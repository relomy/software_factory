import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { requireWriterCredential } from "./credential.ts";
import { gitChildEnv } from "./git-env.mjs";
import { hostGit } from "./host-git.mjs";
import { fenceFor, neutralizeMarkers } from "./markers.mjs";
import { privateGitSetup } from "./private-git-setup.ts";
import {
  assertPublicationDestination,
  validatePublication,
} from "./publication-validation.ts";
import { appendPushRejections, failureReason } from "./push-output.ts";
import { runObservedPush } from "./push-diagnostics.mjs";
import { resolveFactoryPullRequest } from "./publication/factory-pull-request.ts";
import {
  closingReference,
  publicationBranch,
  publishDraftPullRequest,
  reviewedPullRequestBody,
  runMarker,
} from "./publication/pull-request.ts";
import { buildReviewCommentBody } from "./review-comment-body.ts";

export {
  closingReference,
  publicationBranch,
  publishDraftPullRequest,
  resolveFactoryPullRequest,
  runMarker,
};

const execFileAsync = promisify(execFile);

export function reviewMarker(taskId) {
  return `<!-- software-factory-review:${taskId} -->`;
}

export function checksFailedMarker(taskId) {
  return `<!-- software-factory-checks-failed:${taskId} -->`;
}

// Best-effort notice on the pull request that the final checks did not pass after review. It posts only
// for a final-checks `checks-failed` end whose run published through a tracker and has a pull request, and
// the comment is deduplicated by a run-scoped marker, so a repeated call adds nothing. Its text is fixed:
// no model output. It never throws and never changes the run: a failed lookup or write comes back as
// `{ status: "failed", error }` for the caller to record.
//   -> { status: "skipped" } | { status: "posted", commentId } | { status: "failed", error }
export async function notifyFinalChecksFailed({
  publication,
  task,
  state,
  reportTarget,
}) {
  const pullRequest = state.publication?.pullRequest;
  if (
    !publication ||
    state.status !== "checks-failed" ||
    state.failedStage !== "final-checks" ||
    !pullRequest
  ) {
    return { status: "skipped" };
  }
  try {
    const marker = checksFailedMarker(task.id);
    // Only a pull request recorded as draft is said to stay draft; a ready one is left as it was.
    const consequence =
      pullRequest.draft === true
        ? "so this pull request stays draft"
        : "so the review was not completed";
    const comment = await publication.tracker.postReviewComment({
      pullRequest,
      marker,
      body: `${marker}\n\nFinal checks did not pass after review, ${consequence}. ${reportLocation(state, reportTarget)}`,
    });
    return { status: "posted", commentId: comment?.id ?? null };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function unparsedReviewMarker(taskId) {
  return `<!-- software-factory-unparsed-review:${taskId} -->`;
}

// Posts the model's raw, unparsed review on an existing pull request when its result block could not be
// used. `raw` and `error` are untrusted: they appear only in this comment body, fenced and with factory
// markers neutralised, never in a title, body, commit subject or any field the coordinator acts on. The
// comment is deduplicated by a run-scoped marker, so a repeated call adds nothing. Like
// `notifyFinalChecksFailed` it never throws: a failed write comes back as `{ status: "failed", error }`.
//   -> { status: "skipped" } | { status: "posted", commentId } | { status: "failed", error }
export async function postUnparsedReview({
  publication,
  task,
  state,
  reportTarget,
  raw,
  error,
}) {
  const pullRequest = state.publication?.pullRequest;
  if (!publication || !pullRequest) return { status: "skipped" };
  try {
    const marker = unparsedReviewMarker(task.id);
    const text = neutralizeMarkers(raw);
    const fence = fenceFor(text);
    const comment = await publication.tracker.postReviewComment({
      pullRequest,
      marker,
      body: [
        marker,
        "",
        "The review result could not be read, so this is the model's unparsed output, posted as it was written. Nothing in it was used.",
        "",
        `Error: ${neutralizeMarkers(String(error))}`,
        "",
        reportLocation(state, reportTarget),
        "",
        `${fence}text unparsed model output`,
        text,
        fence,
        "",
      ].join("\n"),
    });
    return { status: "posted", commentId: comment?.id ?? null };
  } catch (caught) {
    return {
      status: "failed",
      error: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

// The run report comment when its URL is known, else the report target (qualified, so a report in another
// repository is not mistaken for one here).
function reportLocation(state, reportTarget) {
  const { repo, issue } = reportTarget ?? {};
  if (issue === undefined) return "See the run report for details.";
  const target = repo ? `${repo}#${issue}` : `#${issue}`;
  if (state.report?.commentId && repo) {
    return `See the run report: https://github.com/${repo}/issues/${issue}#issuecomment-${state.report.commentId}.`;
  }
  return `The run report target is ${target}.`;
}

// Update the reviewed branch under its lease before editing, commenting or marking ready.
export async function completeReview({
  publication,
  task,
  state,
  onPost,
  onPush = /** @type {(() => Promise<void>) | undefined} */ (undefined),
}) {
  const { tracker } = publication;
  const priorPublication = state.publication;
  const factoryOwned = state.pullRequestReview?.factoryOwned !== false;
  const headChanged =
    priorPublication !== undefined &&
    state.currentHead !== priorPublication.commit;
  const editRequired =
    factoryOwned && Boolean(state.prEditRequired || headChanged);
  if (editRequired && !tracker.updatePullRequest)
    throw new Error(
      "Publication tracker cannot update the reviewed pull request"
    );
  const published = await publishDraftPullRequest({
    publication,
    task,
    state,
    update: true,
    onPush,
  });
  // Record a successful branch push before the subsequent metadata edit can fail.
  state.publication = published;
  if (editRequired) {
    await tracker.updatePullRequest({
      pullRequest: published.pullRequest,
      body: reviewedPullRequestBody({
        prBody: state.prBody,
        pullRequest: published.pullRequest,
        task,
        closes: publication.closes,
        startingCommit: state.startingCommit,
        commit: published.commit,
      }),
    });
  }
  const marker = reviewMarker(task.id);
  const body = buildReviewCommentBody({ marker, state, published, task });
  const comment = await tracker.postReviewComment({
    pullRequest: published.pullRequest,
    marker,
    body,
  });
  if (comment?.bodyPresent === true) await onPost?.();
  const pullRequest = factoryOwned
    ? await tracker.markReady({ pullRequest: published.pullRequest })
    : published.pullRequest;
  return {
    ...published,
    pullRequest,
    review: {
      commit: published.commit,
      commentId: comment?.id ?? null,
      readyAt: new Date().toISOString(),
    },
  };
}

// Without explicit Git credentials, Git uses ambient authentication.
// Independent publication resolves the destination from read-only source configuration,
// validates in a separate repository, and pushes from the run repository.
export function createGitPublisher({
  repositoryPath,
  remote = "origin",
  repo,
  env = {},
  writerToken = undefined,
  createSetupPreparer = privateGitSetup,
  access,
  diagnosticsDirectory,
}) {
  const run = async (
    args,
    cwd = repositoryPath,
    { transport = "ordinary" } = {}
  ) => {
    const network = ["push", "ls-remote"].includes(args[0]);
    if (network) {
      access?.assertActive(cwd);
      if (access) {
        const destinationIndex = args[0] === "ls-remote" ? 1 : args.length - 2;
        const destination = args[destinationIndex];
        const url =
          destination === remote
            ? (
                await execFileAsync(
                  "git",
                  ["remote", "get-url", "--push", "--all", remote],
                  { cwd: repositoryPath, env: gitChildEnv() }
                )
              ).stdout.trim()
            : destination;
        if (!/^https:\/\/github\.com\/[^@\s]+$/u.test(url))
          throw access.reject();
        // A named remote can push to multiple URLs. Use the validated URL.
        args = [...args];
        args[destinationIndex] = url;
        // Submodule remotes have not been validated or bound to this credential.
        if (args[0] === "push") args.splice(1, 0, "--recurse-submodules=no");
      }
    }
    const childEnv = gitChildEnv({
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...env,
      ...access?.env,
    });
    try {
      if (args[0] === "push" && access && transport !== "validated-push")
        return await runObservedPush({
          args,
          cwd,
          env: childEnv,
          diagnosticsDirectory,
        });
      return await execFileAsync("git", args, { cwd, env: childEnv });
    } catch (error) {
      if (network && access) {
        // Retain only fixed reasons and process metadata from command errors.
        const exit =
          Number.isInteger(error?.code) && error.code >= 0 && error.code <= 255
            ? error.code
            : "unknown";
        const category =
          {
            __proto__: null,
            ENOENT: "unavailable",
            EACCES: "unavailable",
            ETIMEDOUT: "timeout",
            ABORT_ERR: "aborted",
          }[error?.code] ??
          (exit !== "unknown" ? "process-exit" : "command-failure");
        const reason =
          transport === "validated-push"
            ? failureReason(error.stderr ?? "")
            : error.reason;
        const diagnostics = error.hookOutputPath
          ? `; hook-output=${error.hookOutputPath}`
          : "";
        throw access.reject(
          `${reason ? `${reason}; ` : ""}git ${args[0]}; category=${category}; exit=${exit}${error.prePush ? `; pre-push=${error.prePush}` : ""}${diagnostics}`
        );
      }
      if (transport === "validated-push") appendPushRejections(error);
      throw error;
    }
  };
  const intended = async (runRepository, recovery) => {
    // Resolve the actual push URL, including pushurl and pushInsteadOf.
    const configured = (
      await run([
        "remote",
        "get-url",
        "--push",
        ...(recovery ? ["--all"] : []),
        remote,
      ]).catch((error) => {
        if (recovery) throw error;
        return { stdout: remote };
      })
    ).stdout.trim();
    assertPublicationDestination(configured);
    if (recovery && repo) {
      const target =
        /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/iu.exec(
          configured
        )?.[1];
      if (target?.replace(/\.git$/iu, "").toLowerCase() !== repo.toLowerCase())
        throw new Error(
          "The Git publication destination does not match the saved GitHub repository; inspect origin and its push URL"
        );
    }
    const destination =
      configured.includes("://") ||
      /^[^/]+@[^/]+:/u.test(configured) ||
      isAbsolute(configured)
        ? configured
        : resolve(repositoryPath, configured);
    const own = [
      runRepository.sourcePath,
      runRepository.sourceCommonDirectory,
      runRepository.repositoryPath,
    ].filter(Boolean);
    const real = await realpath(destination).catch(() => destination);
    const candidates = await Promise.all(own.map((path) => realpath(path)));
    if (candidates.some((path) => real === path || real === join(path, ".git")))
      throw new Error(
        `Publication remote ${remote} resolves to a run's own repository (${destination}); refusing to publish to it`
      );
    return destination;
  };
  return {
    async retainCommit({ runRepository, commit }) {
      const ref = `refs/factory/publication/${commit}`;
      const home = runRepository.repositoryPath;
      const existing = await run(
        ["for-each-ref", "--format=%(objectname)", ref],
        home
      );
      if (existing.stdout.trim() !== commit)
        await run(["update-ref", ref, commit, ""], home);
      return ref;
    },
    async remoteBranchSha({ branch, runRepository, recovery = false }) {
      const { stdout } = runRepository
        ? await run(
            [
              "ls-remote",
              await intended(runRepository, recovery),
              `refs/heads/${branch}`,
            ],
            runRepository.repositoryPath
          )
        : await run(["ls-remote", remote, `refs/heads/${branch}`]);
      return stdout.trim().split(/\s+/u)[0] || null;
    },
    async publishBranch({
      branch,
      commit,
      startingCommit,
      expectedRemoteSha = /** @type {string | null | undefined} */ (undefined),
      requireAbsent = false,
      recovery = false,
      runRepository,
      setupCommands = /** @type {string[]} */ ([]),
      onPush = /** @type {(() => Promise<void>) | undefined} */ (undefined),
    }) {
      if (!startingCommit)
        throw new Error(
          "Publication requires the run's recorded starting commit"
        );
      const home = runRepository?.repositoryPath ?? repositoryPath;
      try {
        await run(
          ["merge-base", "--is-ancestor", startingCommit, commit],
          home
        );
      } catch {
        throw new Error(
          `Commit ${commit} does not descend from the recorded starting commit ${startingCommit}`
        );
      }
      const ref = `refs/heads/${branch}`;
      const mode =
        expectedRemoteSha || requireAbsent
          ? `--force-with-lease=${ref}:${expectedRemoteSha ?? ""}`
          : "--force";
      if (!runRepository) {
        await onPush?.();
        const result = await run(["push", mode, remote, `${commit}:${ref}`]);
        return {
          branch,
          commit,
          ...(result.prePush ? { prePush: result.prePush } : {}),
        };
      }
      const destination = await intended(runRepository, recovery);
      const { stdout } = await run(["ls-remote", destination, ref], home);
      const observed = stdout.trim().split(/\s+/u)[0] || null;
      const expected = expectedRemoteSha ?? (requireAbsent ? null : observed);
      if (expected !== observed)
        throw new Error(
          `Publication destination changed for ${ref}; expected ${expected ?? "absence"}, observed ${observed ?? "absence"}`
        );
      const prePushHook = await validatePublication({
        sourcePath: repositoryPath,
        home,
        commit,
        old: expected,
        ref,
        destination,
        setupCommands,
        diagnosticsDirectory,
        env: { ...process.env, ...env, ...access?.env },
        writerToken,
        createSetupPreparer,
        rejectHook: access?.reject,
        git: hostGit,
      });
      await onPush?.();
      const result = await run(
        [
          "push",
          "--no-verify",
          "--recurse-submodules=no",
          "--porcelain",
          `--force-with-lease=${ref}:${expected ?? ""}`,
          destination,
          `${commit}:${ref}`,
        ],
        home,
        { transport: "validated-push" }
      );
      if (
        expected !== commit &&
        result.stdout.split("\n").some((line) => line.startsWith("=\t"))
      )
        throw new Error(
          `Publication destination changed for ${ref}; the approved commit arrived during validation`
        );
      return { branch, commit, ...(prePushHook ? { prePushHook } : {}) };
    },
  };
}

// Explicitly opting into the gh fallback allows ambient Git credentials.
export function createProductionPublication({
  credential,
  repositoryPath,
  repo,
  remote = "origin",
  tracker,
  base,
  allowGhFallback = false,
  closes,
  access,
  diagnosticsDirectory,
  createSetupPreparer = privateGitSetup,
}) {
  const token = requireWriterCredential(credential, { allowGhFallback });
  if (!tracker)
    throw new Error("Production publication requires a tracker implementation");
  const basic = token
    ? Buffer.from(`x-access-token:${token}`).toString("base64")
    : null;
  const git = createGitPublisher({
    repositoryPath,
    repo,
    remote,
    access,
    writerToken: token,
    createSetupPreparer,
    diagnosticsDirectory,
    env: !token
      ? {}
      : {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "http.extraHeader",
          GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
        },
  });
  return {
    git,
    tracker,
    ...(base ? { base } : {}),
    ...(closes ? { closes } : {}),
  };
}
