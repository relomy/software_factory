// Why a review has no "before" screenshots when its diff base could not be served: a fixed set of short reasons, the
// only text about the base that reaches the pull request caption. What the base's own output said stays in the run's
// private evidence (`beforeDetail`).
export const BEFORE_REASONS = {
  "checkout-failed": "its checkout failed",
  "wrong-commit": "its checkout was not at the requested commit",
  "mount-refused": "it could not be mounted in the review sandbox",
  "install-failed": "its dependencies did not install",
  "setup-timed-out": "its setup timed out",
  "time-cap": "preparing it took longer than 2 minutes",
  "server-exited": "its server exited",
  "server-timed-out": "its server did not answer in time",
  "server-failed": "its server could not be started",
} as const;

export type BeforeReason = keyof typeof BEFORE_REASONS;

// A reason with the raw text it came from, which only the private evidence keeps.
export interface BeforeFailure {
  reason: BeforeReason;
  detail?: string;
}

export const beforeNoteFor = (reason: BeforeReason) =>
  `the base could not be served (${BEFORE_REASONS[reason]})`;

const NOTES = new Set<string>(
  (Object.keys(BEFORE_REASONS) as BeforeReason[]).map(beforeNoteFor),
);

export const isBeforeNote = (text: string) => NOTES.has(text);
