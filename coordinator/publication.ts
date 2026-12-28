import type { ActiveWriterSession } from "./writer-session.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import { createGitPublisher } from "./publication/git-publisher.ts";
import type { Publication } from "./publication/pull-request.ts";
import { resolveFactoryPullRequest } from "./publication/factory-pull-request.ts";
import {
  publicationBranch,
  publishDraftPullRequest,
} from "./publication/pull-request.ts";
import {
  closingReference,
  pullRequestBody,
  repairedBody,
  runMarker,
} from "./publication/pull-request-body.ts";

export {
  closingReference,
  publicationBranch,
  publishDraftPullRequest,
  pullRequestBody,
  repairedBody,
  resolveFactoryPullRequest,
  runMarker,
};
export { isFactoryText, withTextHash } from "./publication/text-hash.ts";
export {
  existingReviewScreenshotsBlock,
  withReviewScreenshotsBlock,
  type ReviewScreenshots,
} from "./publication/review-screenshots-block.ts";
export { createGuardedGit } from "./publication/guarded-git.ts";
export {
  createGitPublisher,
  type ChangedFile,
} from "./publication/git-publisher.ts";
export type {
  Reservation,
  ReservationRequest,
} from "./publication/reservation-push.ts";
export {
  checksFailedMarker,
  completeReview,
  notifyFinalChecksFailed,
  postUnparsedReview,
  reviewMarker,
  unparsedReviewMarker,
} from "./publication/review-comments.ts";

// The writer session says who pushes: `github-app` through its guarded access, `explicit-credential` through a git
// header built from the session's token, `gh-fallback` through ambient Git credentials. A `none` session writes
// nothing, so it is refused.
export function createProductionPublication({
  session,
  repositoryPath,
  repo,
  remote = "origin",
  tracker,
  base,
  closes,
  diagnosticsDirectory,
  createSetupPreparer = privateGitSetup,
}: {
  session: ActiveWriterSession;
  repositoryPath: string;
  repo?: string;
  remote?: string;
  tracker: Publication["tracker"];
  base?: string;
  closes?: string;
  diagnosticsDirectory?: string;
  createSetupPreparer?: typeof privateGitSetup;
}) {
  if ((session.mode as string) === "none")
    throw new Error("GitHub writes require a writer session that can write");
  const access = session.gitAccess;
  const token =
    session.mode === "explicit-credential" ? session.secrets()[0] : undefined;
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
    secrets: session.secrets,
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
