import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function publicationBranch(taskId) {
  return `factory/${taskId}`;
}

export function runMarker(taskId) {
  return `<!-- software-factory-run:${taskId} -->`;
}

// Publication seam. `publication = { git, tracker, base? }` are injected effects:
//   git.publishBranch({ branch, commit, startingCommit, expectedRemoteSha? }) -> { branch, commit }
//   tracker.findPullRequest({ branch, marker }) -> { number, url, draft } | null
//   tracker.createDraftPullRequest({ branch, base, title, body }) -> { number, url, draft }
// Initial publication force-pushes; later updates (expectedRemoteSha) use an expected-SHA lease.
export async function publishDraftPullRequest({ publication, task, state }) {
  const { git, tracker, base = "main" } = publication;
  const branch = publicationBranch(task.id);
  const commit = state.currentHead;
  const prior = state.publication;
  if (prior && prior.commit === commit) return prior;

  await git.publishBranch({
    branch,
    commit,
    startingCommit: state.startingCommit,
    ...(prior ? { expectedRemoteSha: prior.commit } : {}),
  });

  const marker = runMarker(task.id);
  let pullRequest = prior?.pullRequest ?? await tracker.findPullRequest({ branch, marker });
  if (!pullRequest) {
    pullRequest = await tracker.createDraftPullRequest({
      branch,
      base,
      title: task.title ?? task.id,
      body: `${marker}\n\nDraft pull request for run \`${task.id}\`.\n\nStarting commit: ${state.startingCommit ?? "unknown"}\nHead: ${commit}\n`,
    });
  }
  return { branch, commit, startingCommit: state.startingCommit ?? null, pullRequest };
}

export function reviewMarker(taskId) {
  return `<!-- software-factory-review:${taskId} -->`;
}

// Final review handoff, run only after final checks passed on `state.currentHead`.
//   tracker.postReviewComment({ pullRequest, marker, body }) -> { id }
//   tracker.markReady({ pullRequest }) -> { number, url, draft }
// The branch is updated with an expected-SHA lease against the last published commit, so a remote
// head that moved since publication refuses the push and nothing further is written.
export async function completeReview({ publication, task, state }) {
  const { tracker } = publication;
  const published = await publishDraftPullRequest({ publication, task, state });
  const marker = reviewMarker(task.id);
  const summary = state.reviewSummary ? `\n${state.reviewSummary}\n` : "";
  const comment = await tracker.postReviewComment({
    pullRequest: published.pullRequest,
    marker,
    body: `${marker}\n\nFinal review of run \`${task.id}\` completed on commit ${published.commit}; final checks passed on that commit.\n${summary}`,
  });
  const pullRequest = await tracker.markReady({ pullRequest: published.pullRequest });
  return {
    ...published,
    pullRequest,
    review: { commit: published.commit, commentId: comment?.id ?? null, readyAt: new Date().toISOString() },
  };
}

// Git effect over a local checkout (a bare repo or any URL is a valid remote).
// `env` carries git credential configuration for production; nothing is read from an ambient login.
export function createGitPublisher({ repositoryPath, remote = "origin", env = {} }) {
  const run = (args) => execFileAsync("git", args, {
    cwd: repositoryPath,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
  return {
    async publishBranch({ branch, commit, startingCommit, expectedRemoteSha }) {
      if (startingCommit) {
        try {
          await run(["merge-base", "--is-ancestor", startingCommit, commit]);
        } catch {
          throw new Error(`Commit ${commit} does not descend from the recorded main commit ${startingCommit}`);
        }
      }
      const ref = `refs/heads/${branch}`;
      const mode = expectedRemoteSha ? `--force-with-lease=${ref}:${expectedRemoteSha}` : "--force";
      await run(["push", mode, remote, `${commit}:${ref}`]);
      return { branch, commit };
    },
  };
}

// Production writers use an explicit scoped credential when given. Without one they fail closed unless the
// caller opts in with `allowGhFallback` (operator decision 2026-11-09, issue #1 deferred), in which case git
// uses the ambient git/gh credentials and the caller must record the fallback identity.
export function requireWriterCredential(credential, { allowGhFallback = false } = {}) {
  const token = typeof credential === "string" ? credential : credential?.token;
  if (typeof token !== "string" || token.trim() === "") {
    if (allowGhFallback) return null;
    throw new Error("Draft PR publication requires an explicit scoped writer credential unless the gh fallback is explicitly allowed");
  }
  return token;
}

export function createProductionPublication({ credential, repositoryPath, remote = "origin", tracker, base, allowGhFallback = false }) {
  const token = requireWriterCredential(credential, { allowGhFallback });
  if (!tracker) throw new Error("Production publication requires a tracker implementation");
  const basic = token ? Buffer.from(`x-access-token:${token}`).toString("base64") : null;
  const git = createGitPublisher({
    repositoryPath,
    remote,
    env: !token ? {} : {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "http.extraHeader",
      GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
    },
  });
  return { git, tracker, ...(base ? { base } : {}) };
}
