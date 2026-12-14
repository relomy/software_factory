// Why a `checks-failed` run ended, from its check facts and setup facts. A run decides it once, when it ends, and saves
// it as its reason kind; retry reads that kind, and reads these facts itself only for a record saved before kinds.
import { COMMIT } from "./execution-run.ts";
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

/** Every retry basis that a `checks-failed` record's check facts can give. */
export const CHECK_FACTS_BASES = ["pre-existing", "setup"] as const;

/** A retry basis that a `checks-failed` record's check facts can give. */
export type CheckFactsBasis = (typeof CHECK_FACTS_BASES)[number];

/** A `checks-failed` retry basis a kind names that the check facts cannot give: the retry needs new issue input. */
export type NewInputBasis = "unknown-failures" | "correction-budget-spent";

/** The retry basis each `checks-failed` kind names. The one map between kinds and bases: an end saves the kind of the
 * basis its facts give, and the run outcome retries a kind on its basis. `unknown-failures` and
 * `correction-budget-spent` name themselves, and are retried only on new issue input. */
export const CHECKS_FAILED_KIND_BASIS: Readonly<
  Record<ChecksFailedKind, CheckFactsBasis | NewInputBasis>
> = {
  "pre-existing": "pre-existing",
  "setup-on-starting-commit": "setup",
  "unknown-failures": "unknown-failures",
  "correction-budget-spent": "correction-budget-spent",
};

/** Every basis a saved `checks-failed` kind names, which a retry line names too. */
export const CHECKS_FAILED_BASES = Object.values(CHECKS_FAILED_KIND_BASIS);

/** The kind a `checks-failed` end saves: the kind that names the retry basis its facts give, else
 * `correction-budget-spent` when the correction budget was spent, and otherwise `unknown-failures`, an end with no
 * retryable cause established. */
export function checksFailedKind(
  facts: CheckFacts,
  { budgetSpent }: { budgetSpent: boolean },
): ChecksFailedKind {
  const basis = checkFactsBasis(facts);
  const named = (
    Object.entries(CHECKS_FAILED_KIND_BASIS) as Array<
      [ChecksFailedKind, CheckFactsBasis | NewInputBasis]
    >
  ).find(([, kindBasis]) => basis !== null && kindBasis === basis);
  if (named) return named[0];
  return budgetSpent ? "correction-budget-spent" : "unknown-failures";
}

/** The retry basis a `checks-failed` record's facts give: `pre-existing` when no stage failed and every failure of the
 * last check attempt was pre-existing, `setup` when setup failed on the starting commit before any implementation
 * completed and the head is still that commit, otherwise none. */
export function checkFactsBasis(facts: CheckFacts): CheckFactsBasis | null {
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
      (item) => item.phase === "implementation" && item.status === "completed",
    )
  );
}

function isSetupFailure(
  failure: SavedSetupFailure | undefined,
  startingCommit: string | undefined,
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
