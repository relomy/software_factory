// Why a `checks-failed` run ended, from its check facts and setup facts. A run decides it once, when it ends, and saves
// it as its reason kind; retry reads that kind, and reads these facts itself only for a record saved before kinds.
import type { ChecksFailedKind } from "./reason-kind.ts";
import type { SetupFailure } from "./sandbox-setup.ts";

/** The facts of a `checks-failed` record that say whether it ended for a retryable cause. The record is unvalidated
 * JSON. */
export interface CheckFacts {
  failedStage?: string;
  checkAttempts?: Array<{ attribution?: Array<{ attribution?: string }> }>;
  setupFailure?: SavedSetupFailure;
  startingCommit?: string;
  currentHead?: string;
  history?: Array<{ phase?: string; status?: string }>;
}

/** The setup failure an ended record saved, with the commit it ran on. */
export type SavedSetupFailure = Partial<SetupFailure> & { commit?: string };

const COMMIT = /^[0-9a-f]{40}$/u;

/** The kind a `checks-failed` end saves: `pre-existing` or `setup-on-starting-commit` exactly when its facts give that
 * retry basis, `correction-budget-spent` when the correction budget was spent, and otherwise `unknown-failures`, an
 * end with no retryable cause established. */
export function checksFailedKind(
  facts: CheckFacts,
  { budgetSpent }: { budgetSpent: boolean }
): ChecksFailedKind {
  const basis = checkFactsBasis(facts);
  if (basis === "pre-existing") return "pre-existing";
  if (basis === "setup") return "setup-on-starting-commit";
  return budgetSpent ? "correction-budget-spent" : "unknown-failures";
}

/** The retry basis a `checks-failed` record's facts give: `pre-existing` when no stage failed and every failure of the
 * last check attempt was pre-existing, `setup` when setup failed on the starting commit before any implementation
 * completed and the head is still that commit, otherwise none. */
export function checkFactsBasis(
  facts: CheckFacts
): "pre-existing" | "setup" | null {
  if (!facts.failedStage) {
    const attribution = Array.isArray(facts.checkAttempts)
      ? facts.checkAttempts.at(-1)?.attribution
      : undefined;
    if (
      Array.isArray(attribution) &&
      attribution.length > 0 &&
      attribution.every((item) => item?.attribution === "pre-existing")
    )
      return "pre-existing";
  }
  return setupOnStartingCommit(facts) ? "setup" : null;
}

/** Setup failed on the starting commit, before any implementation completed, and the head is still that commit. */
export function setupOnStartingCommit(facts: CheckFacts): boolean {
  return (
    facts.failedStage === "setup" &&
    isSetupFailure(facts.setupFailure, facts.startingCommit) &&
    typeof facts.startingCommit === "string" &&
    COMMIT.test(facts.startingCommit) &&
    facts.currentHead === facts.startingCommit &&
    !facts.history?.some(
      (item) => item.phase === "implementation" && item.status === "completed"
    )
  );
}

function isSetupFailure(
  failure: SavedSetupFailure | undefined,
  startingCommit: string | undefined
) {
  const { command, output, commit, timedOut, exitCode, timeoutMs } =
    failure ?? {};
  if (
    typeof command !== "string" ||
    !command.trim() ||
    typeof output !== "string" ||
    commit !== startingCommit
  )
    return false;
  if (timedOut === true)
    return exitCode === null && Number.isFinite(timeoutMs) && timeoutMs! > 0;
  return (
    timedOut === false &&
    Number.isInteger(exitCode) &&
    exitCode !== 0 &&
    timeoutMs === undefined
  );
}
