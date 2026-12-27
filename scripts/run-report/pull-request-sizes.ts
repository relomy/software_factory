// The pull requests the run report reads about through `gh`.

/** Runs `gh` with the arguments and returns its standard output. */
export type RunGh = (args: string[]) => string;

export interface PullRequestRef {
  repository: string;
  number: number;
}

export const pullRequestUrl = ({ repository, number }: PullRequestRef) =>
  `https://github.com/${repository}/pull/${number}`;
