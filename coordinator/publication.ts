import { requireWriterCredential } from "./writer-session.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import { createGitPublisher } from "./publication/git-publisher.ts";
import type { GitAccess } from "./publication/guarded-git.ts";
import type { Publication } from "./publication/pull-request.ts";
import { resolveFactoryPullRequest } from "./publication/factory-pull-request.ts";
import {
  publicationBranch,
  publishDraftPullRequest,
} from "./publication/pull-request.ts";
import {
  closingReference,
  runMarker,
} from "./publication/pull-request-body.ts";

export {
  closingReference,
  publicationBranch,
  publishDraftPullRequest,
  resolveFactoryPullRequest,
  runMarker,
};
export { createGitPublisher } from "./publication/git-publisher.ts";
export {
  checksFailedMarker,
  completeReview,
  notifyFinalChecksFailed,
  postUnparsedReview,
  reviewMarker,
  unparsedReviewMarker,
} from "./publication/review-comments.ts";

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
}: {
  credential?: unknown;
  repositoryPath: string;
  repo?: string;
  remote?: string;
  tracker: Publication["tracker"];
  base?: string;
  allowGhFallback?: boolean;
  closes?: string;
  access?: GitAccess;
  diagnosticsDirectory?: string;
  createSetupPreparer?: typeof privateGitSetup;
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
    writerToken: token as string | undefined,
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
