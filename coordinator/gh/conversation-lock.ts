// The gh tracker's conversation lock: lock an issue's or pull request's conversation so that only collaborators can
// comment from then on. A lock never expires and is never undone here. GitHub's issue endpoint serves pull requests too.
// Private to `coordinator/gh.ts`.
import type { GhCall } from "./issue-labels.ts";

interface ConversationLockDependencies {
  repo: string;
  /** The writer secrets, which a failure never carries. */
  secrets: () => readonly string[];
  call: GhCall;
}

export function conversationLock({
  repo,
  secrets,
  call: rawCall,
}: ConversationLockDependencies) {
  const call: GhCall = async (...args) => {
    try {
      return await rawCall(...args);
    } catch (error) {
      // gh stderr must never carry the credential into a diagnostic.
      if (error instanceof Error)
        for (const secret of [...secrets()].sort((a, b) => b.length - a.length))
          if (secret && error.message.includes(secret))
            error.message = error.message.replaceAll(secret, "[redacted]");
      throw error;
    }
  };
  // Locks the conversation unless it is locked already. Throws when GitHub refuses; the caller decides what that means.
  async function lockConversation({
    number,
  }: {
    number: number;
  }): Promise<"locked" | "already-locked"> {
    const issue = JSON.parse(
      (await call(
        ["api", `repos/${repo}/issues/${number}`],
        undefined,
        undefined,
        "read conversation lock"
      )) || "null"
    ) as { locked?: boolean } | null;
    if (issue?.locked) return "already-locked";
    // No reason: GitHub's reasons name why a thread was closed, and this one is closed to outsiders for safety.
    await call(
      [
        "api",
        "--method",
        "PUT",
        `repos/${repo}/issues/${number}/lock`,
        "--input",
        "-",
      ],
      "{}",
      undefined,
      "lock conversation"
    );
    return "locked";
  }
  return { lockConversation };
}
