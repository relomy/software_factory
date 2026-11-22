import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { isAbsolute, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { requireWriterCredential } from "./credential.ts";
import { gitChildEnv } from "./git-env.mjs";
import { hostGit } from "./host-git.mjs";
import { fenceFor, neutralizeMarkers } from "./markers.mjs";
import { provisionSandboxHooks } from "./sandbox-hooks.mjs";
import { runObservedPush } from "./push-diagnostics.mjs";

const execFileAsync = promisify(execFile);

export function publicationBranch(taskId) {
  return `factory/${taskId}`;
}

export function runMarker(taskId) {
  return `<!-- software-factory-run:${taskId} -->`;
}

function pullRequestBody({ prBody, task, closes, startingCommit, commit }) {
  const marker = runMarker(task.id);
  const closesLine = closes ? `Closes ${closes}\n` : "";
  return `${prBody.trimEnd()}\n\n${marker}\n${closesLine}Starting commit: ${startingCommit}\nHead: ${commit}\n`;
}

function reviewedPullRequestBody({
  prBody,
  pullRequest,
  task,
  closes,
  startingCommit,
  commit,
}) {
  const existingBody = pullRequest?.body;
  const markerIndex =
    existingBody?.search(/<!--[ \t]*software-factory-run:/iu) ?? -1;
  if (markerIndex < 0)
    return pullRequestBody({ prBody, task, closes, startingCommit, commit });
  const existingFooter = existingBody.slice(markerIndex);
  const headLine = /^Head:[ \t]*[^\r\n]*/mu;
  const footer = headLine.test(existingFooter)
    ? existingFooter.replace(headLine, `Head: ${commit}`)
    : `${existingFooter.trimEnd()}\nHead: ${commit}\n`;
  return `${prBody.trimEnd()}\n\n${footer.trimStart()}`;
}

// Publication seam. `publication = { git, tracker, base? }` are injected effects:
//   git.remoteBranchSha({ branch }) -> sha | null
//   git.publishBranch({ branch, commit, startingCommit, expectedRemoteSha?, runRepository?, setupCommands? }) -> { branch, commit }
//   tracker.findPullRequest({ branch, marker }) -> { number, url, draft, state? } | null  (any state)
//   tracker.createDraftPullRequest({ branch, base, title, body }) -> { number, url, draft }
// `publication.closes` (optional) is the source issue reference ("#8" or "owner/repo#8"); when set, the
// created body carries a `Closes <ref>` line so the issue closes on merge.
// Initial publication replaces the remote branch (it is regenerated from the recorded starting commit);
// every later update uses an expected-SHA lease. The remote ref is read before and verified after, so a
// retry never trusts recorded state alone. `update` marks a call that must lease against an existing
// remote branch even when the run has no recorded publication.
export async function publishDraftPullRequest({
  publication,
  task,
  state,
  update = false,
  recovery = false,
  reportOnly = false,
}) {
  const { git, tracker, base = "main", closes } = publication;
  const prior = state.publication;
  const branch = prior?.branch ?? publicationBranch(task.id);
  const commit = state.currentHead;
  if (!state.startingCommit)
    throw new Error("Publication requires the run's recorded starting commit");

  // A run in independent storage publishes from there, never from the source checkout it was cloned from.
  const independent = {
    ...(state.runRepository ? { runRepository: state.runRepository } : {}),
    ...(recovery ? { recovery } : {}),
  };
  const setupCommands = state.executionConfig?.setupCommands ?? [];
  const remoteSha = await git.remoteBranchSha({ branch, ...independent });
  const marker = runMarker(task.id);
  let recoveredPullRequest;
  if (recovery) {
    if (remoteSha && remoteSha !== commit)
      throw new Error(
        "The remote publication branch points to a different commit; inspect the branch before retrying"
      );
    recoveredPullRequest = await tracker.findPullRequest({
      branch,
      marker,
      recovery,
    });
    if (
      recoveredPullRequest &&
      (!remoteSha ||
        ["closed", "merged"].includes(recoveredPullRequest.state) ||
        recoveredPullRequest.crossRepository ||
        (recoveredPullRequest.head && recoveredPullRequest.head !== commit) ||
        (recoveredPullRequest.baseBranch &&
          recoveredPullRequest.baseBranch !== base) ||
        (prior?.pullRequest &&
          recoveredPullRequest.number !== prior.pullRequest.number))
    )
      throw new Error(
        "The existing pull request conflicts with saved publication; inspect it before retrying"
      );
    if ((prior?.pullRequest || reportOnly) && !recoveredPullRequest)
      throw new Error(
        "The saved pull request could not be reconciled; inspect it before retrying"
      );
    if (
      reportOnly &&
      (recoveredPullRequest.head !== commit ||
        recoveredPullRequest.baseBranch !== base ||
        recoveredPullRequest.state !== "open" ||
        recoveredPullRequest.crossRepository !== false ||
        recoveredPullRequest.draft !== prior.pullRequest.draft)
    )
      throw new Error(
        "The published pull request no longer matches the saved outcome; inspect it before retrying"
      );
    if (reportOnly) return prior;
  }
  let expectedRemoteSha;
  if (prior) {
    if (remoteSha !== commit && remoteSha !== prior.commit) {
      throw new Error(
        `Remote branch ${branch} moved to ${remoteSha ?? "nothing"} since publication at ${prior.commit}; refusing to overwrite it`
      );
    }
    expectedRemoteSha = prior.commit;
  } else if (update) {
    if (!remoteSha)
      throw new Error(
        `There is no remote branch ${branch} to update; refusing an unguarded force push`
      );
    expectedRemoteSha = remoteSha;
  }
  if (remoteSha !== commit) {
    await git.publishBranch({
      branch,
      commit,
      startingCommit: state.startingCommit,
      ...(expectedRemoteSha ? { expectedRemoteSha } : {}),
      ...(recovery ? { requireAbsent: true } : {}),
      ...independent,
      ...(state.runRepository ? { setupCommands } : {}),
    });
  }
  const verified = await git.remoteBranchSha({ branch, ...independent });
  if (verified !== commit)
    throw new Error(
      `Remote branch ${branch} is at ${verified ?? "nothing"} after publishing, expected ${commit}`
    );
  if (!recovery && prior && prior.commit === commit && prior.pullRequest)
    return prior;

  let pullRequest = recovery
    ? recoveredPullRequest
    : (prior?.pullRequest ??
      (await tracker.findPullRequest({ branch, marker })));
  if (pullRequest && ["closed", "merged"].includes(pullRequest.state)) {
    throw new Error(
      `Pull request #${pullRequest.number} for run ${task.id} is ${pullRequest.state}; not creating a duplicate`
    );
  }
  if (!pullRequest) {
    // GitHub closes the source issue when this pull request merges into the default branch.
    pullRequest = await tracker.createDraftPullRequest({
      branch,
      base,
      title: state.prTitle,
      body: pullRequestBody({
        prBody: state.prBody,
        task,
        closes,
        startingCommit: state.startingCommit,
        commit,
      }),
    });
  }
  return {
    ...(recovery ? prior : {}),
    branch,
    commit,
    startingCommit: state.startingCommit,
    pullRequest: recovery
      ? { ...prior?.pullRequest, ...pullRequest }
      : pullRequest,
  };
}

// Resolves an existing factory pull request for a PR-head run: it must be open, carry a factory run
// marker, and live on a factory branch. Returns the facts the run records, with the head read now.
//   tracker.getPullRequest({ number }) -> { number, url, draft, state, branch, head, baseBranch, crossRepository, body }
export async function resolveFactoryPullRequest({ tracker, number }) {
  const pr = await tracker.getPullRequest({ number });
  if (pr.state !== "open")
    throw new Error(
      `Pull request #${number} is ${pr.state}; only an open pull request can be reviewed`
    );
  if (pr.crossRepository !== false)
    throw new Error(
      `Pull request #${number} head is in a different repository or its repository could not be confirmed; only same-repository pull requests can be reviewed`
    );
  return {
    number: pr.number,
    url: pr.url,
    draft: pr.draft,
    title: pr.title,
    body: pr.body,
    branch: pr.branch,
    head: pr.head,
    baseBranch: pr.baseBranch,
    crossRepository: pr.crossRepository,
  };
}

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

// Final review handoff, run only after final checks passed on `state.currentHead`.
//   tracker.postReviewComment({ pullRequest, marker, body }) -> { id }
//   tracker.markReady({ pullRequest }) -> { number, url, draft }
// The branch is updated with an expected-SHA lease against the last published commit (or, without a
// recorded publication, the remote branch as read now), so a remote head that moved since refuses the push
// and nothing further is written.
export async function completeReview({ publication, task, state }) {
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
  const summary = state.reviewSummary ? `\n${state.reviewSummary}\n` : "";
  // A PR whose diff against its target was empty at the reviewed head has nothing to review: say so, rather
  // than describing a review of changes that did not exist. A reviewer commit makes the diff non-empty.
  const comparison = state.pullRequestReview;
  const nothingToReview =
    comparison?.diffEmpty === true && published.commit === comparison.head;
  const comment = await tracker.postReviewComment({
    pullRequest: published.pullRequest,
    marker,
    body: nothingToReview
      ? `${marker}\n\nNothing to review in this PR: its diff against \`${comparison.targetBranch}\` (merge-base ${comparison.mergeBase}, head ${comparison.head}) is empty, so no changes were reviewed. Final checks of run \`${task.id}\` passed on commit ${published.commit}.\n${summary}`
      : `${marker}\n\nFinal review of run \`${task.id}\` completed on commit ${published.commit}; final checks passed on that commit.\n${summary}`,
  });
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

// Git effect over a local checkout (a bare repo or any URL is a valid remote).
// `env` carries git credential configuration when an explicit credential was given; in the gh fallback it is
// empty and git uses its ambient credentials.
// A call that names a `runRepository` (a run in independent storage) never touches `repositoryPath`'s objects
// or refs: the remote is resolved from that source configuration (read only) to an explicit URL, and the
// push runs from a clean checkout of the approved head created in the run repository, which has no remotes.
export function createGitPublisher({
  repositoryPath,
  remote = "origin",
  repo,
  env = {},
  access,
  diagnosticsDirectory,
}) {
  const run = async (args, cwd = repositoryPath) => {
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
        // Use exactly the URL just validated. A named remote can push to every
        // configured pushurl, even though `get-url` without --all shows only one.
        args = [...args];
        args[destinationIndex] = url;
        // Submodule remotes have not been validated or bound to this credential.
        if (args[0] === "push") args.splice(1, 0, "--recurse-submodules=no");
      }
    }
    try {
      if (args[0] === "push" && access)
        return await runObservedPush({
          args,
          cwd,
          env: gitChildEnv({
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            ...env,
            ...access.env,
          }),
          diagnosticsDirectory,
        });
      return await execFileAsync("git", args, {
        cwd,
        env: gitChildEnv({
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          ...env,
          ...access?.env,
        }),
      });
    } catch (error) {
      if (network && access) {
        // execFile errors include arguments and raw output. Retain only closed
        // process metadata, never the original error (including as a cause).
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
        const reason = error.reason ? `${error.reason}; ` : "";
        const diagnostics = error.hookOutputPath
          ? `; hook-output=${error.hookOutputPath}`
          : "";
        throw access.reject(
          `${reason}git ${args[0]}; category=${category}; exit=${exit}${error.prePush ? `; pre-push=${error.prePush}` : ""}${diagnostics}`
        );
      }
      throw error;
    }
  };
  const intended = async (runRepository, recovery) => {
    // `--push` honours `pushurl` and `pushInsteadOf`, as a plain `git push <remote>` does, so the own-repository
    // guard checks the URL that is actually pushed to.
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
    async remoteBranchSha({ branch, runRepository, recovery }) {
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
      expectedRemoteSha,
      requireAbsent,
      recovery,
      runRepository,
      setupCommands = [],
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
        const result = await run(["push", mode, remote, `${commit}:${ref}`]);
        return {
          branch,
          commit,
          ...(result.prePush ? { prePush: result.prePush } : {}),
        };
      }
      const destination = await intended(runRepository, recovery);
      const checkout = await mkdtemp(join(dirname(home), "publication-"));
      try {
        await run(["worktree", "add", "--detach", checkout, commit], home);
        const hooks = await provisionSandboxHooks({
          sourcePath: home,
          worktreePath: checkout,
          git: hostGit,
        });
        if (hooks.outcome === "unavailable")
          throw new Error(
            `Publication hooks are unavailable in the approved checkout: ${hooks.reason}`
          );
        const head = (await run(["rev-parse", "HEAD"], checkout)).stdout.trim();
        const status = (
          await run(
            ["status", "--porcelain", "--untracked-files=all"],
            checkout
          )
        ).stdout.trim();
        if (head !== commit || status !== "")
          throw new Error(
            `Publication checkout is not a clean checkout of ${commit}`
          );
        // The hook runs the target's tests in this checkout, so install its dependencies here first.
        await runSetup(setupCommands, checkout);
        // The target repository's own pre-push hook dispatches here, against the approved tree.
        const result = await run(
          ["push", mode, destination, `${commit}:${ref}`],
          checkout
        );
        return {
          branch,
          commit,
          ...(result.prePush ? { prePush: result.prePush } : {}),
        };
      } finally {
        await run(["worktree", "remove", "--force", checkout], home).catch(
          () => {}
        );
        await rm(checkout, { recursive: true, force: true });
      }
    },
  };
}

// The repository's configured setup (.factory.json) runs host-side in the fresh publication checkout, in order.
// The checkout holds the approved head, which contains model-authored files, so setup gets an allowlisted
// environment (no writer credential or other operator secret) and package lifecycle scripts are disabled for npm.
// Other package managers need their own equivalent. Setup still runs outside Seatbelt (see docs/adr/0001-publication-setup-and-hook-run-host-side.md).
const SETUP_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TERM",
  "LANG",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
async function runSetup(commands, cwd) {
  const env = { GIT_TERMINAL_PROMPT: "0", npm_config_ignore_scripts: "true" };
  for (const [name, value] of Object.entries(process.env))
    if (SETUP_ENV_ALLOWLIST.includes(name) || name.startsWith("LC_"))
      env[name] = value;
  for (const command of commands) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Publication setup commands must complete in declaration order.
      await execFileAsync("/bin/sh", ["-c", command], {
        cwd,
        env,
        timeout: SETUP_TIMEOUT_MS,
      });
    } catch (error) {
      const detail = `${error.stderr ?? ""}${error.stdout ?? ""}`.trim();
      // oxlint-disable-next-line eslint/preserve-caught-error -- Keep the bounded setup summary; a raw subprocess cause would retain additional output.
      throw new Error(
        `Publication setup ${
          error.killed
            ? `timed out after ${SETUP_TIMEOUT_MS}ms`
            : `exited with code ${error.code}`
        }: ${command}${detail ? `\n${detail.slice(-4000)}` : ""}`
      );
    }
  }
}

// Production writers use an explicit scoped credential when given; otherwise they fail closed unless the
// caller opts in with `allowGhFallback` (operator decision 2026-11-09), in which case git uses the ambient
// credentials and the run records the fallback identity (see gh.mjs resolveWriterIdentity).
// The closing keyword target for a source issue: bare `#N` within the pull request's repository, `owner/repo#N`
// when the issue lives in another repository.
export function closingReference({ issue, issueRepo, repo }) {
  return issueRepo && issueRepo !== repo
    ? `${issueRepo}#${issue}`
    : `#${issue}`;
}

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
