// Locks a request's issue conversation, so that only collaborators can comment from then on; the lock never expires and
// is not undone when the run ends. A failed lock is reported, never a reason to stop: the trusted-text guard
// (`trusted-text.ts`) is what keeps the run safe, and the lock only narrows who can write more text. Callers lock only
// once the author checks have passed: a request refused for its author is left alone. Only issue runs (Implement,
// Explore) lock, and they lock their issue. A Review never locks its pull request: GitHub refuses the App's own review
// comment on a locked pull request (HTTP 403 "issue is locked"), though it accepts the App's comments on an issue it
// locked. Managed admission can still refuse the owner's own request after the lock.

/** The tracker operation this needs. */
export interface ConversationLocker {
  lockConversation: (request: {
    number: number;
  }) => Promise<"locked" | "already-locked">;
}

/** Locks the issue's conversation; a failure goes to `report` (the run's output, stderr, by default). */
export async function lockRequestConversation(
  tracker: ConversationLocker,
  { number }: { number: number },
  report: (line: string) => void = (line) => console.error(line),
): Promise<void> {
  try {
    await tracker.lockConversation({ number });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown failure";
    report(
      `Could not lock the conversation of issue #${number} (${reason}); the run continues, and only trusted authors' text reaches the model`,
    );
  }
}
