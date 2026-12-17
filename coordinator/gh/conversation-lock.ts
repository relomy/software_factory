// The gh tracker's conversation lock: lock an issue's or pull request's conversation so that only collaborators can
// comment from then on. A lock never expires and is never undone here. GitHub's issue endpoint serves pull requests too.
// Private to `coordinator/gh.ts`.
import { CONVERSATION_LOCK_OPERATIONS } from "../writer-failure.ts";
import { redactingCall, type GhCall } from "./issue-labels.ts";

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
  const call = redactingCall(rawCall, secrets);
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
        CONVERSATION_LOCK_OPERATIONS.read,
      )) || "null",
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
      CONVERSATION_LOCK_OPERATIONS.lock,
    );
    return "locked";
  }
  return { lockConversation };
}
