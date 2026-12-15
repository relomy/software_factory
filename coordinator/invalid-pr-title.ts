// The `invalid-pr-title` end: the target's `commit-msg` hook rejected the pull request title the implementation wrote,
// so publication refuses to open the draft. The run flow turns this error into a `needs-human` end.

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
