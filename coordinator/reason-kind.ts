// The reason kinds a `needs-human` end carries in run state (`reasonKind`), defined in GLOSSARY.md under
// "needs-human". `finish` (`run-outcome.ts`) accepts only these, the run outcome reads each one and decides its retry
// eligibility (`run-outcome-read.ts`), the run report words each one in an exhaustive switch
// (`report/status-explanation.ts`), and retry text decides whether a retry line names each one (`retry-text.ts`,
// held to it by `retry-reason-kinds.test.ts`), so a new kind fails typecheck until it is read, has a retry decision,
// report wording and retry-text wording.
export type ReasonKind =
  | "question"
  | "blocked"
  | "correction-exhausted"
  | "invalid-pr-text"
  | "invalid-result";

/** Why a `checks-failed` end ended, one per end, saved in the same `reasonKind` field and defined in GLOSSARY.md under
 * "checks-failed". `finish` requires one for every `checks-failed` end (`run-outcome.ts`), `checksFailedKind` decides
 * it (`checks-failed-kind.ts`), and the run outcome reads each one and decides its retry eligibility
 * (`run-outcome-read.ts`). */
export type ChecksFailedKind =
  | "pre-existing"
  | "unknown-failures"
  | "correction-budget-spent"
  | "setup-on-starting-commit";

/** A phase that stopped for a human: a `question` needs a decision, `blocked` could not proceed. Each is both an
 * implementation or correction result and the reason kind of the end it causes. */
export type HumanStop = Extract<ReasonKind, "question" | "blocked">;

export function isHumanStop(value: unknown): value is HumanStop {
  return value === "question" || value === "blocked";
}

/** The blocker of an ended run. A human stop always writes the `blocker` field, `null` when it gave none, so a record
 * that has the field uses it; only a record saved before ends kept their own blocker (no field) falls back to the
 * implementation's. */
export function blockerOf(state: {
  blocker?: string | null;
  implementationReport?: { blocker?: string | null } | null;
}): string | undefined {
  const blocker = Object.hasOwn(state, "blocker")
    ? state.blocker
    : state.implementationReport?.blocker;
  return blocker ?? undefined;
}
