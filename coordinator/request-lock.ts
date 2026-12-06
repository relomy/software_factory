// Locks an accepted request's conversation, so that only collaborators can comment from then on; the lock never expires
// and is not undone when the run ends. A failed lock is reported, never a reason to stop: the trusted-text guard
// (`trusted-text.ts`) is what keeps the run safe, and the lock only narrows who can write more text.

/** The tracker operation this needs; a tracker without it cannot lock. */
interface ConversationLocker {
  lockConversation?: (request: {
    number: number;
  }) => Promise<"locked" | "already-locked">;
}

/** The issue or pull request the request was made on. */
interface RequestConversation {
  kind: "issue" | "pull request";
  number: number;
}

export async function lockRequestConversation(
  tracker: ConversationLocker,
  { kind, number }: RequestConversation
): Promise<void> {
  try {
    if (!tracker.lockConversation)
      throw new Error("the writer cannot lock a conversation");
    await tracker.lockConversation({ number });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown failure";
    console.error(
      `Could not lock the conversation of ${kind} #${number} (${reason}); the run continues, and only trusted authors' text reaches the model`
    );
  }
}
