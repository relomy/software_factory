// gh-backed production adapters for the injected reporter / publication / discussion seams.
//
// Writer identity (operator decision 2026-11-09, issue #1 deferred) is the writer session's: its scoped credential
// when given, otherwise the operator's current `gh` identity, recorded so the fallback is visible, never silent.
//
// All gh access goes through the session's command runner `gh(args, { env, input }) -> stdout`, so tests use a fake
// session and never reach GitHub.
import { createIssueReporter } from "./report.ts";
import {
  closingReference,
  createProductionPublication,
} from "./publication.ts";
import { repositorySlug } from "./host-git.ts";
import { createGhRunner } from "./gh/command-runner.ts";
import { createGhTracker } from "./gh/tracker.ts";
import { trustPolicyOf } from "./trusted-text.ts";
import type { ActivityTarget } from "./activity.ts";
import type { ActiveWriterSession } from "./writer-session.ts";
import type { DiscussionRequest } from "./gh/discussion.ts";

export { createGhRunner };
export { createGhTracker };
export type { ListedIssue, NewIssue } from "./gh/tracker.ts";

// Builds every production writer for a `--implement-from-main` run from the run's writer session: the session gives
// the identity, the `gh` runner (token already set) and the guarded git access.
// `closesIssue` is the source issue a draft pull request should close on merge (implementation runs only);
// `closesRepo` names its repository when it differs from `repo`.
export async function createGhWriters({
  repo,
  issue,
  closesIssue,
  closesRepo,
  session,
  repositoryPath,
  remote,
  base = "main",
  diagnosticsDirectory,
}: {
  repo?: string;
  issue?: number;
  closesIssue?: number | null;
  closesRepo?: string;
  session: ActiveWriterSession;
  repositoryPath: string;
  remote?: string;
  base?: string;
  diagnosticsDirectory?: string;
}) {
  const { gh } = session;
  const identity = await session.identity();
  const trust = trustPolicyOf(identity);
  const tracker = createGhTracker({
    repo,
    gh,
    secrets: session.secrets,
    trust,
  });
  const reporter = createIssueReporter({ session, client: tracker });
  const closes =
    closesIssue === undefined || closesIssue === null
      ? undefined
      : closingReference({ issue: closesIssue, issueRepo: closesRepo, repo });
  const publication = createProductionPublication({
    session,
    repositoryPath,
    repo,
    remote,
    tracker,
    base,
    closes,
    diagnosticsDirectory,
  });
  const discussionReader = async (request?: {
    sourceIssue?: { repo: string; issue: number };
    pullRequest?: DiscussionRequest["pullRequest"];
  }) => {
    if (!request) return tracker.readDiscussion({ issue });
    const source = request.sourceIssue;
    const sourceTracker = source
      ? createGhTracker({
          repo: source.repo,
          gh,
          secrets: session.secrets,
          trust,
        })
      : undefined;
    const issueDiscussion = sourceTracker
      ? await sourceTracker.readDiscussion({ issue: source!.issue })
      : [];
    return [
      ...issueDiscussion,
      ...(await tracker.readDiscussion({ pullRequest: request.pullRequest })),
    ];
  };
  return {
    identity,
    tracker,
    secrets: session.secrets,
    ...(session.activityGh
      ? {
          activityTracker: (target: ActivityTarget) =>
            createActivityTracker({ target, session }),
        }
      : {}),
    reporter,
    publication,
    discussionReader,
    report: { repo, issue, reporter },
  };
}

// The label transport for a run with no report writers (a task-file run): the session's runner, bound to the source
// issue's repository. Built lazily by the caller, so a skipped run never reaches a credential. The identity never
// contains the token.
export async function createActivityTracker({
  target,
  session,
}: {
  target: ActivityTarget;
  session: ActiveWriterSession;
}) {
  const { repo, number: issue } = target;
  return {
    tracker: createGhTracker({
      repo,
      gh: session.activityGh?.({ repo, issue }) ?? session.gh,
      secrets: session.secrets,
    }),
    identity: await session.identity(),
  };
}

// Wiring for `--implement-from-main`: the issue is the report target, main the PR base; the session says who writes.
export async function createImplementationWriters({
  repositoryPath,
  issue,
  closesIssue,
  closesRepo,
  session,
  diagnosticsDirectory,
  repo,
  base = "main",
}: {
  repositoryPath: string;
  issue?: number;
  closesIssue?: number;
  closesRepo?: string;
  session: ActiveWriterSession;
  diagnosticsDirectory?: string;
  repo?: string;
  base?: string;
}) {
  const slug = repo ?? repositorySlug(repositoryPath);
  return createGhWriters({
    repo: slug,
    issue,
    closesIssue,
    closesRepo,
    session,
    diagnosticsDirectory,
    repositoryPath,
    base,
  });
}
