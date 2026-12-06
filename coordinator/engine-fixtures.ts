export const task = {
  id: "pilot-task",
  title: "Pilot request",
  request: "Unify the loader behavior.",
  input: {
    head: "1".repeat(40),
  },
};
export const coordinatorIdentity = {
  commit: "a".repeat(40),
  dirty: false,
  dirtyDigest: null,
};
export const implemented = (
  head: string,
  extra: Record<string, unknown> = {}
) => ({
  result: "implemented",
  head,
  prTitle: "feat: update behavior",
  prBody:
    "## Summary\nChange\n## Evidence\nBefore and after\n## Merge Danger\nDoor and scope",
  ...extra,
});

// A publication git adapter whose commits change no workflow file and whose remote branch is at the head `remote` reads.
export const gitAt = (remote: () => string | null | undefined) => ({
  workflowFilesChanged: async (): Promise<string[]> => [],
  remoteBranchSha: async () => remote() ?? null,
});

// A fresh run corrects an introduced check failure, so a saved checks-failed state with its correction budget
// unspent (what --resume-checks continues) comes from an operator abort at the failing check.
export function abortedAtFailingChecks() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    failingChecks: <Result>(result: Result): Result => {
      controller.abort();
      return result;
    },
  };
}
