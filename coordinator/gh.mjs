// gh-backed production adapters for the injected reporter / publication / discussion seams.
//
// Writer identity (operator decision 2026-11-09, issue #1 deferred): use the explicitly supplied scoped
// credential when given, otherwise fall back to the operator's current `gh` identity. The identity mode
// is always recorded (see resolveWriterIdentity) so the fallback is visible, never silent.
//
// All gh access goes through an injected command runner `gh(args, { env, input }) -> stdout`, so tests
// use a fake and never reach GitHub.
import { spawn } from "node:child_process";
import { createIssueReporter } from "./report.mjs";
import {
  closingReference,
  createProductionPublication,
} from "./publication.mjs";
import { repositorySlug } from "./host-git.mjs";
import { withoutLangfuseEnv } from "./git-env.mjs";
import { credentialToken } from "./credential.ts";
import { findByMarker } from "./markers.mjs";

export function createGhRunner({ command = "gh", env = {} } = {}) {
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        signal: options.signal,
        env: {
          ...withoutLangfuseEnv(process.env),
          GH_PROMPT_DISABLED: "1",
          GIT_TERMINAL_PROMPT: "0",
          ...env,
          ...options.env,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout);
        else {
          const message = `gh ${args[0] ?? ""} failed (exit ${code}): ${stderr.trim()}`;
          const parsedStatus = /\(HTTP (\d{3})\)\s*$/u.exec(message)?.[1];
          const status = Number(parsedStatus);
          reject(
            Object.assign(new Error(message), {
              exitCode: code,
              ...(Number.isInteger(status) && status >= 100 && status <= 599
                ? { status }
                : {}),
            })
          );
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    });
}

// Returns { mode: "explicit-credential" | "gh-fallback", login: string | null }. Never contains the token.
export async function resolveWriterIdentity({
  credential,
  strictIdentity = false,
  gh = createGhRunner(),
} = {}) {
  const token = credentialToken(credential);
  let login = null;
  try {
    const out = (
      await gh(
        ["api", "user", "--jq", ".login"],
        token ? { env: { GH_TOKEN: token } } : {}
      )
    ).trim();
    login = out || null;
    if (strictIdentity && !login)
      throw new Error("GitHub returned no writer login");
  } catch (error) {
    if (strictIdentity) throw error;
    login = null;
  }
  return { mode: token ? "explicit-credential" : "gh-fallback", login };
}

const FACTORY_MARKER = "<!-- software-factory-";

export function createGhTracker({
  repo,
  gh = createGhRunner(),
  credential,
} = {}) {
  if (!repo) throw new Error("gh tracker requires a repo (owner/name)");
  const token = credentialToken(credential);
  const env = token ? { GH_TOKEN: token } : undefined;
  const call = (args, input, signal, operation, activityLabel) =>
    gh(args, {
      ...(env ? { env } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(signal ? { signal } : {}),
      ...(operation ? { operation, activityLabel } : {}),
    });
  const json = async (args) => JSON.parse((await call(args)) || "null");
  const pages = async (path) => {
    const data = await json(["api", path, "--paginate", "--slurp"]);
    return (data ?? []).flat();
  };

  const listComments = async (issue) =>
    pages(`repos/${repo}/issues/${issue}/comments`);

  async function postComment(issue, body) {
    const created = JSON.parse(
      (await call(
        [
          "api",
          "--method",
          "POST",
          `repos/${repo}/issues/${issue}/comments`,
          "--input",
          "-",
        ],
        JSON.stringify({ body })
      )) || "null"
    );
    return { id: created?.id ?? null };
  }

  async function updateComment(issue, id, body) {
    const updated = JSON.parse(
      (await call(
        [
          "api",
          "--method",
          "PATCH",
          `repos/${repo}/issues/comments/${id}`,
          "--input",
          "-",
        ],
        JSON.stringify({ body })
      )) || "null"
    );
    return { id: updated?.id ?? id };
  }

  const who = (entry) => entry.user?.login ?? "unknown";
  const visible = (entry) =>
    typeof entry.body === "string" &&
    entry.body.trim() !== "" &&
    !entry.body.includes(FACTORY_MARKER);

  // Issue activity labels: complete observation and one named label added or removed, nothing else. GitHub
  // documents POST .../labels as adding to the existing labels (PUT is the replacing form, never used here) but
  // does not say a missing label is refused, so the label's existence is checked first and it is never created.
  const labelCall = async (
    repoName,
    args,
    input,
    signal,
    operation,
    activityLabel
  ) => {
    // GitHub slugs are case-insensitive and the saved association is lower-cased, so the match is too.
    if (String(repoName).toLowerCase() !== repo.toLowerCase())
      throw new Error(`This tracker writes to ${repo}, not ${repoName}`);
    try {
      return await call(args, input, signal, operation, activityLabel);
    } catch (error) {
      // gh stderr must never carry the credential into a diagnostic.
      if (token && error instanceof Error && error.message.includes(token))
        error.message = error.message.replaceAll(token, "[redacted]");
      throw error;
    }
  };

  return {
    listComments,
    createComment: async (issue, body) => postComment(issue, body),
    updateComment: async (issue, id, body) => updateComment(issue, id, body),

    async readIssueLabels({ repo: repoName, issue, signal }) {
      const out = await labelCall(
        repoName,
        [
          "api",
          `repos/${repo}/issues/${issue}/labels?per_page=100`,
          "--paginate",
          "--slurp",
        ],
        undefined,
        signal
      );
      const pagesOfLabels = JSON.parse(out || "null");
      const labels = Array.isArray(pagesOfLabels) ? pagesOfLabels.flat() : null;
      if (!labels || labels.some((label) => typeof label?.name !== "string"))
        throw new Error("GitHub returned an incomplete label list");
      return labels.map((label) => label.name);
    },

    async addIssueLabel({ repo: repoName, issue, label, signal }) {
      try {
        await labelCall(
          repoName,
          ["api", `repos/${repo}/labels/${encodeURIComponent(label)}`],
          undefined,
          signal,
          "activity label existence read",
          label
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        // oxlint-disable-next-line eslint/preserve-caught-error -- Preserve the label failure summary without retaining raw transport fields or nested causes.
        throw new Error(
          error?.status === 404
            ? `Repository label ${label} could not be found or accessed; it is not created. If missing, create it with gh label create ${label} (${error.message})`
            : `Repository label ${label} cannot be read; it is not created (${error.message})`
        );
      }
      try {
        await labelCall(
          repoName,
          [
            "api",
            "--method",
            "POST",
            `repos/${repo}/issues/${issue}/labels`,
            "--input",
            "-",
          ],
          JSON.stringify({ labels: [label] }),
          signal,
          "activity label add",
          label
        );
      } catch (error) {
        if (signal?.aborted || error?.status !== 404) throw error;
        // oxlint-disable-next-line eslint/preserve-caught-error -- Keep the label setup guidance without retaining raw transport fields or causes.
        throw new Error(
          `Repository label ${label} could not be added; if missing, create it with gh label create ${label} (${error.message})`
        );
      }
    },

    async removeIssueLabel({ repo: repoName, issue, label, signal }) {
      try {
        await labelCall(
          repoName,
          [
            "api",
            "--method",
            "DELETE",
            `repos/${repo}/issues/${issue}/labels/${encodeURIComponent(label)}`,
          ],
          undefined,
          signal,
          "activity label remove",
          label
        );
      } catch (error) {
        if (signal?.aborted || error?.status !== 404) throw error;
        // oxlint-disable-next-line eslint/preserve-caught-error -- Preserve the failure summary without retaining raw transport fields or causes.
        throw new Error(
          `Repository label ${label} could not be removed; it may not be on the issue or may not exist (${error.message})`
        );
      }
    },

    async findPullRequest({ branch, marker, recovery }) {
      // All states: a closed or merged pull request must be found so the caller never creates a duplicate.
      const list = await json([
        "pr",
        "list",
        "--repo",
        repo,
        "--head",
        branch,
        "--state",
        "all",
        "--json",
        recovery
          ? "number,url,isDraft,body,state,headRefOid,baseRefName,isCrossRepository"
          : "number,url,isDraft,body,state",
      ]);
      if (
        recovery &&
        (list.length > 1 || (list.length === 1 && !findByMarker(list, marker)))
      )
        throw new Error(
          "A conflicting pull request uses the publication branch; inspect it before retrying"
        );
      const found = findByMarker(list, marker);
      return found
        ? {
            number: found.number,
            url: found.url,
            draft: Boolean(found.isDraft),
            state: String(found.state ?? "open").toLowerCase(),
            ...(recovery
              ? {
                  head: found.headRefOid,
                  baseBranch: found.baseRefName,
                  crossRepository: found.isCrossRepository,
                }
              : {}),
          }
        : null;
    },

    async getPullRequest({ number }) {
      const pr = await json([
        "pr",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        "number,url,isDraft,state,headRefName,headRefOid,baseRefName,isCrossRepository,title,body",
      ]);
      return {
        number: pr.number,
        url: pr.url,
        draft: Boolean(pr.isDraft),
        state: String(pr.state).toLowerCase(),
        branch: pr.headRefName,
        head: pr.headRefOid,
        baseBranch: pr.baseRefName,
        crossRepository: pr.isCrossRepository,
        title: pr.title,
        body: pr.body ?? "",
      };
    },

    async createDraftPullRequest({ branch, base, title, body }) {
      const out = await call(
        [
          "pr",
          "create",
          "--repo",
          repo,
          "--draft",
          "--head",
          branch,
          "--base",
          base,
          "--title",
          title,
          "--body-file",
          "-",
        ],
        body
      );
      const url = out.trim().split("\n").at(-1);
      const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
      if (!Number.isInteger(number))
        throw new Error(
          `Could not read the pull request number from gh output: ${url}`
        );
      return { number, url, draft: true };
    },

    async updatePullRequest({ pullRequest, body }) {
      await call(
        [
          "pr",
          "edit",
          String(pullRequest.number),
          "--repo",
          repo,
          "--body-file",
          "-",
        ],
        body
      );
      return pullRequest;
    },

    async postReviewComment({ pullRequest: { number }, marker, body }) {
      const existing = findByMarker(await listComments(number), marker);
      const comment = existing ?? (await postComment(number, body));
      return {
        id: comment.id,
        bodyPresent: !existing || existing.body === body,
      };
    },

    async markReady({ pullRequest }) {
      await call(["pr", "ready", String(pullRequest.number), "--repo", repo]);
      return { ...pullRequest, draft: false };
    },

    // Human discussion for the reviewer: the issue and, once it exists, its pull request.
    async readDiscussion({ issue, pullRequest }) {
      const lines = [];
      if (issue !== undefined && issue !== null) {
        const body = await json(["api", `repos/${repo}/issues/${issue}`]);
        if (body && visible(body))
          lines.push(`issue #${issue} (${who(body)}): ${body.body.trim()}`);
        for (const comment of await pages(
          `repos/${repo}/issues/${issue}/comments`
        )) {
          if (visible(comment))
            lines.push(
              `issue #${issue} comment (${who(comment)}): ${comment.body.trim()}`
            );
        }
      }
      if (pullRequest?.number !== undefined) {
        const n = pullRequest.number;
        for (const comment of await pages(
          `repos/${repo}/issues/${n}/comments`
        )) {
          if (visible(comment))
            lines.push(
              `pull request #${n} comment (${who(comment)}): ${comment.body.trim()}`
            );
        }
        for (const comment of await pages(
          `repos/${repo}/pulls/${n}/comments`
        )) {
          if (visible(comment))
            lines.push(
              `pull request #${n} inline comment (${who(comment)})${comment.path ? ` on ${comment.path}` : ""}: ${comment.body.trim()}`
            );
        }
        for (const review of await pages(`repos/${repo}/pulls/${n}/reviews`)) {
          if (visible(review))
            lines.push(
              `pull request #${n} review ${review.state} (${who(review)}): ${review.body.trim()}`
            );
        }
      }
      return lines;
    },
  };
}

// Resolves identity once and builds every production writer for a `--implement-from-main` run.
// `closesIssue` is the source issue a draft pull request should close on merge (implementation runs only);
// `closesRepo` names its repository when it differs from `repo`.
export async function createGhWriters({
  repo,
  issue,
  closesIssue,
  closesRepo,
  credential,
  repositoryPath,
  remote,
  base = "main",
  strictIdentity = false,
  access,
  diagnosticsDirectory,
  gh = createGhRunner(),
}) {
  const token = credentialToken(credential);
  const identity = await resolveWriterIdentity({
    credential: token,
    gh,
    strictIdentity,
  });
  const tracker = createGhTracker({ repo, gh, credential: token });
  const allowGhFallback = !token;
  const reporter = createIssueReporter({
    credential: token,
    client: tracker,
    allowGhFallback,
  });
  const closes =
    closesIssue === undefined || closesIssue === null
      ? undefined
      : closingReference({ issue: closesIssue, issueRepo: closesRepo, repo });
  const publication = createProductionPublication({
    credential: token,
    repositoryPath,
    repo,
    remote,
    tracker,
    base,
    allowGhFallback,
    closes,
    access,
    diagnosticsDirectory,
  });
  const discussionReader = ({ pullRequest } = {}) =>
    tracker.readDiscussion({ issue, pullRequest });
  return {
    identity,
    tracker,
    reporter,
    publication,
    discussionReader,
    report: { repo, issue, reporter },
  };
}

export const WRITER_TOKEN_ENV = "FACTORY_WRITER_TOKEN";

// The label transport for a run with no report writers (a task-file run): the same credential rule as the writers
// (FACTORY_WRITER_TOKEN, otherwise the operator's gh login), bound to the source issue's repository. Built lazily
// by the caller, so a skipped run never reaches a credential. The identity never contains the token.
export async function createActivityTracker({
  repo,
  env = process.env,
  strictIdentity = false,
  gh = createGhRunner(),
}) {
  const credential = credentialToken(env[WRITER_TOKEN_ENV]);
  const identity = await resolveWriterIdentity({
    credential,
    gh,
    strictIdentity,
  });
  return { tracker: createGhTracker({ repo, gh, credential }), identity };
}

// Wiring for `--implement-from-main`: the issue is the report target, main the PR base; the credential is FACTORY_WRITER_TOKEN when set (never argv), else the current gh identity, recorded.
/** @param {{ repositoryPath: string, issue?: number, closesIssue?: number, closesRepo?: string, env?: Record<string, string | undefined>, strictIdentity?: boolean, access?: unknown, diagnosticsDirectory: string, gh?: unknown, repo?: string, base?: string }} options */
export async function createImplementationWriters({
  repositoryPath,
  issue,
  closesIssue,
  closesRepo,
  env = process.env,
  strictIdentity = false,
  access,
  diagnosticsDirectory,
  gh,
  repo,
  base = "main",
}) {
  const slug = repo ?? repositorySlug(repositoryPath);
  return createGhWriters({
    repo: slug,
    issue,
    closesIssue,
    closesRepo,
    credential: env[WRITER_TOKEN_ENV],
    strictIdentity,
    access,
    diagnosticsDirectory,
    repositoryPath,
    base,
    ...(gh ? { gh } : {}),
  });
}
