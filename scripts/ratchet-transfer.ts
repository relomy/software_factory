// Transfer-time guard for a file whose only Allowance entry is `typescript-only`.
// Dropping that entry leaves no source-to-destination record, so the staged and
// committed checks cannot tell the move from an independent deletion and
// addition; Git's rename detection is verified here, once, before the entry goes.
import {
  BaseAllowanceError,
  readRenames,
  type GitRun,
} from "./ratchet-base-allowance.ts";

// Why the transfer must not drop `from`'s entry, or undefined when it may.
export function typeScriptTransferRefusal(
  from: string,
  to: string,
  options: { root: string; git: GitRun; baseRef?: string }
): string | undefined {
  if (from === to) return `${from} and ${to} are the same file`;
  if (!to.endsWith(".ts")) {
    return `${to}: destination must end in .ts for a typescript-only transfer`;
  }
  try {
    if (readRenames(options).some((r) => r.from === from && r.to === to)) {
      return undefined;
    }
  } catch (error) {
    if (!(error instanceof BaseAllowanceError)) throw error;
    return error.message;
  }
  return `Git must detect ${from} as a rename to ${to} before its typescript-only entry is dropped; stage the rename (git mv) and keep it above Git's similarity threshold`;
}
