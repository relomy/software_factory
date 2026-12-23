// The files a run's commits changed, with their net line counts. Private to `coordinator/publication.ts` through
// `git-publisher.ts`.

import { hostGit } from "../host-git.ts";

/** A path the run's commits touched, with its net line counts from the merge-base to the published head. */
export type ChangedFile = { path: string } & (
  | { added: number; deleted: number }
  | { binary: true }
);

/** The paths `commit` changed since `startingCommit`, sorted: those each commit touched, or with `netOnly` those whose
 * content differs between the two. */
export function listChangedFiles({
  repository,
  startingCommit,
  commit,
  netOnly,
}: {
  repository: string;
  startingCommit: string;
  commit: string;
  netOnly: boolean;
}) {
  const records = (...args: string[]) =>
    hostGit(repository, ...args)
      .split("\0")
      .filter(Boolean);
  const touched = netOnly
    ? records(
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        startingCommit,
        commit,
      )
    : records(
        "log",
        "--diff-merges=separate",
        "--format=",
        "--name-only",
        "--no-renames",
        "-z",
        `${startingCommit}..${commit}`,
      );
  const net = new Map(
    records(
      "diff",
      "--numstat",
      "--no-renames",
      "-z",
      `${startingCommit}...${commit}`,
    ).map((record) => {
      const [added, deleted, ...rest] = record.split("\t");
      const path = rest.join("\t");
      // Git prints `-` for both counts of a binary file.
      const file: ChangedFile =
        added === "-"
          ? { path, binary: true }
          : { path, added: Number(added), deleted: Number(deleted) };
      return [path, file];
    }),
  );
  // A path whose changes cancel out has no net record; it stays listed.
  return [...new Set(touched)]
    .sort()
    .map(
      (path): ChangedFile => net.get(path) ?? { path, added: 0, deleted: 0 },
    );
}
