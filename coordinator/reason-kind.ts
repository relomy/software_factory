// The reason kinds a `needs-human` end carries in run state (`reasonKind`), defined in GLOSSARY.md under
// "needs-human". `finish` (`run-outcome.ts`) accepts only these, the run report words each one in an exhaustive switch
// (`report/status-explanation.ts`), and `retry-reason-kinds.test.ts` decides each one's retry treatment, so a new kind
// fails typecheck until it has report wording and a retry decision.
export type ReasonKind =
  | "question"
  | "blocked"
  | "correction-exhausted"
  | "invalid-pr-text"
  | "invalid-result";
