// The `invalid-pr-title` end: the target's `commit-msg` hook rejected the pull request title the implementation wrote,
// so publication refuses to open the draft. The run flow turns this error into a `needs-human` end.

/**
 * The target's `commit-msg` hook verdict on a title as of the starting commit: `passed` when it accepts, `rejected`
 * with its output when it refuses, `not-checked` when no hook was found.
 */
export type TitleVerdict =
  | { outcome: "passed" }
  | { outcome: "rejected"; output: string }
  | { outcome: "not-checked" };

/** The title check outcomes a saved run records: a rejection ends the run instead. */
export type SavedTitleCheck = Exclude<TitleVerdict["outcome"], "rejected">;

export type TitleCheck = (request: {
  title: string;
  startingCommit: string;
}) => Promise<TitleVerdict>;

/** Publication refused to open the pull request because the target's `commit-msg` hook rejected `title`. */
export class InvalidPrTitle extends Error {
  readonly title: string;
  readonly hookOutput: string;

  constructor(title: string, hookOutput: string) {
    super(
      `The target's commit-msg hook rejected the pull request title "${title}"${hookOutput ? `: ${hookOutput}` : ""}`,
    );
    this.name = "InvalidPrTitle";
    this.title = title;
    this.hookOutput = hookOutput;
  }
}
