// A test double for the tests whose subject is not publication transport: the real publisher's reads, with a
// publishBranch that force-pushes to the fixture remote from the work checkout. Production has no such push; it
// refuses a run without a run repository. Not a test file.
import { createGitPublisher } from "./publication.ts";
import { git as scratchGit } from "../scripts/test-support/scratch-git-repo.ts";

type Options = Parameters<typeof createGitPublisher>[0];
type PublishArgs = Parameters<
  ReturnType<typeof createGitPublisher>["publishBranch"]
>[0];

export function directPushPublisher(options: Options) {
  const real = createGitPublisher(options);
  const { repositoryPath, remote = "origin" } = options;
  const git = (...args: string[]) => scratchGit(repositoryPath, ...args);
  return {
    ...real,
    async publishBranch({
      branch,
      commit,
      startingCommit,
      expectedRemoteSha,
      requireAbsent,
      onPush,
    }: PublishArgs) {
      if (!startingCommit)
        throw new Error(
          "Publication requires the run's recorded starting commit",
        );
      try {
        git("merge-base", "--is-ancestor", startingCommit, commit);
      } catch {
        throw new Error(
          `Commit ${commit} does not descend from the recorded starting commit ${startingCommit}`,
        );
      }
      const ref = `refs/heads/${branch}`;
      const mode =
        expectedRemoteSha || requireAbsent
          ? `--force-with-lease=${ref}:${expectedRemoteSha ?? ""}`
          : "--force";
      await onPush?.();
      git("push", mode, remote, `${commit}:${ref}`);
      return { branch, commit };
    },
  };
}
