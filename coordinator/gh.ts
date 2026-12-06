// gh-backed production adapters for the injected reporter / publication / discussion seams.
//
// Writer identity (operator decision 2026-11-09, issue #1 deferred): use the explicitly supplied scoped
// credential when given, otherwise fall back to the operator's current `gh` identity. The identity mode
// is always recorded (see resolveWriterIdentity) so the fallback is visible, never silent.
//
// All gh access goes through an injected command runner `gh(args, { env, input }) -> stdout`, so tests
// use a fake and never reach GitHub.
import { createIssueReporter } from "./report.mjs";
import {
  closingReference,
  createProductionPublication,
} from "./publication.ts";
import { repositorySlug } from "./host-git.ts";
import { credentialToken } from "./credential.ts";
import { createGhRunner } from "./gh/command-runner.ts";
import { createGhTracker } from "./gh/tracker.ts";
import type { GhRunner } from "./gh/command-runner.ts";
import type { DiscussionRequest } from "./gh/discussion.ts";

export { createGhRunner };
export { createGhTracker };

/** The guarded Git access a production publication pushes through. */
type GitAccess = Parameters<typeof createProductionPublication>[0]["access"];

/** The writer identity a run records: how the credential was chosen and the login it acts as. Never the token. */
interface WriterIdentity {
  mode: string;
  login: string | null;
}

// Returns { mode: "explicit-credential" | "gh-fallback" | "github-app", login: string | null }. Never contains the token.
// A writer source that establishes its own identity passes it as `identity`: the GitHub App's installation token
// cannot read `GET /user`, so its `<slug>[bot]` login, confirmed by the installation, satisfies the strict rule.
export async function resolveWriterIdentity({
  credential,
  strictIdentity = false,
  gh = createGhRunner(),
  identity,
}: {
  credential?: unknown;
  strictIdentity?: boolean;
  gh?: GhRunner;
  identity?: WriterIdentity;
} = {}) {
  if (identity) return identity;
  const token = credentialToken(credential);
  let login: string | null = null;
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
  identity: establishedIdentity,
}: {
  repo?: string;
  issue?: number;
  closesIssue?: number | null;
  closesRepo?: string;
  credential?: unknown;
  repositoryPath: string;
  remote?: string;
  base?: string;
  strictIdentity?: boolean;
  access?: GitAccess;
  diagnosticsDirectory?: string;
  gh?: GhRunner;
  identity?: WriterIdentity;
}) {
  const token = credentialToken(credential);
  const identity = await resolveWriterIdentity({
    credential: token,
    gh,
    strictIdentity,
    identity: establishedIdentity,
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
  const discussionReader = async (request?: {
    sourceIssue?: { repo: string; issue: number };
    pullRequest?: DiscussionRequest["pullRequest"];
  }) => {
    if (!request) return tracker.readDiscussion({ issue });
    const source = request.sourceIssue;
    const sourceTracker = source
      ? createGhTracker({ repo: source.repo, gh, credential: token })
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
  identity: establishedIdentity,
}: {
  repo: string;
  env?: NodeJS.ProcessEnv;
  strictIdentity?: boolean;
  gh?: GhRunner;
  identity?: WriterIdentity;
}) {
  const credential = credentialToken(env[WRITER_TOKEN_ENV]);
  const identity = await resolveWriterIdentity({
    credential,
    gh,
    strictIdentity,
    identity: establishedIdentity,
  });
  return { tracker: createGhTracker({ repo, gh, credential }), identity };
}

// Wiring for `--implement-from-main`: the issue is the report target, main the PR base; the credential is FACTORY_WRITER_TOKEN when set (never argv), else the current gh identity, recorded.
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
  identity,
}: {
  repositoryPath: string;
  issue?: number;
  closesIssue?: number;
  closesRepo?: string;
  env?: Record<string, string | undefined>;
  strictIdentity?: boolean;
  access?: GitAccess;
  diagnosticsDirectory?: string;
  gh?: GhRunner;
  repo?: string;
  base?: string;
  identity?: WriterIdentity;
}) {
  const slug = repo ?? repositorySlug(repositoryPath);
  return createGhWriters({
    repo: slug,
    issue,
    closesIssue,
    closesRepo,
    credential: env[WRITER_TOKEN_ENV],
    strictIdentity,
    identity,
    access,
    diagnosticsDirectory,
    repositoryPath,
    base,
    ...(gh ? { gh } : {}),
  });
}
