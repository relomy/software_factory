// The results of a pull request review (`--review-pr`, ADR 0019): the findings list the second turn gives, the fix
// outcomes the third gives, and the one `reviewed` result the runner builds from both and the first turn's prose.
// The turns after the first run in the review's own session, which was launched without a result schema, so both
// replies are read as `<factory-result>` blocks and held to the shapes below (`agent-result-reading.ts`).
import {
  FINDING_AXES,
  FINDING_SEVERITIES,
  isOneOf,
  MISTAKE_TYPES,
  type ReviewFinding,
} from "./review-findings.ts";

/** The names the later turns are read under. They are not phases: the phase stays `review`. */
export const PR_REVIEW_LIST = "review-list";
export const PR_REVIEW_SETTLE = "review-settle";
export const PR_REVIEW_FIX = "review-fix";

export const isPrReviewTurn = (name: string) =>
  name === PR_REVIEW_LIST ||
  name === PR_REVIEW_SETTLE ||
  name === PR_REVIEW_FIX;

/** What the settle turn says of one suspicion. */
export const SETTLE_STATUSES = ["confirmed", "ruled-out", "blocked"] as const;

/** What the fix turn reports for one finding. */
export const FIX_STATUSES = ["fixed", "unresolved"] as const;

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** A finding as the list turn gives it: the review's own judgement, before any fix. */
export interface ListedFinding {
  axis: ReviewFinding["axis"];
  title: string;
  path: string;
  line: number | null;
  body: string;
  severity: ReviewFinding["severity"];
  confirmed: boolean;
  /** The kind of mistake the list turn named; absent when it named none. */
  mistakeType?: ReviewFinding["mistakeType"];
  /** Set when the settle turn was asked about this suspicion. */
  settle?: ReviewFinding["settle"];
}

/** What the settle turn says of one suspicion, by its number in the list it was given (from 1). */
export interface SettleOutcome {
  number: number;
  status: (typeof SETTLE_STATUSES)[number];
  severity?: ReviewFinding["severity"];
  reason: string;
}

/** What the fix turn says of one confirmed finding, by its number in the list it was given (from 1). */
export interface FixOutcome {
  number: number;
  status: (typeof FIX_STATUSES)[number];
  reason?: string;
  commit?: string;
}

function listedFindingError(item: unknown, index: number) {
  const at = `review findings[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!FINDING_AXES.includes(item.axis as never))
    return `${at} axis must be one of ${FINDING_AXES.join(", ")}`;
  for (const key of ["title", "path", "body"])
    if (!isText(item[key])) return `${at} ${key} must be a non-empty string`;
  if (
    item.line !== null &&
    item.line !== undefined &&
    !(Number.isInteger(item.line) && (item.line as number) > 0)
  )
    return `${at} line must be a positive integer or null`;
  if (!FINDING_SEVERITIES.includes(item.severity as never))
    return `${at} severity must be one of ${FINDING_SEVERITIES.join(", ")}`;
  if (typeof item.confirmed !== "boolean")
    return `${at} confirmed must be true or false`;
  if (
    item.mistakeType !== null &&
    item.mistakeType !== undefined &&
    !isOneOf(MISTAKE_TYPES, item.mistakeType)
  )
    return `${at} mistakeType must be one of ${MISTAKE_TYPES.join(", ")}`;
  return undefined;
}

function fixOutcomeError(item: unknown, index: number) {
  const at = `fix outcomes[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!Number.isInteger(item.number) || (item.number as number) < 1)
    return `${at} number must be a positive integer`;
  if (!FIX_STATUSES.includes(item.status as never))
    return `${at} status must be one of ${FIX_STATUSES.join(", ")}`;
  if (item.status === "unresolved" && !isText(item.reason))
    return `${at} is unresolved and needs a non-empty reason`;
  return undefined;
}

function settleOutcomeError(item: unknown, index: number) {
  const at = `settle outcomes[${index}]`;
  if (!isRecord(item)) return `${at} must be an object`;
  if (!Number.isInteger(item.number) || (item.number as number) < 1)
    return `${at} number must be a positive integer`;
  if (!SETTLE_STATUSES.includes(item.status as never))
    return `${at} status must be one of ${SETTLE_STATUSES.join(", ")}`;
  if (!isText(item.reason)) return `${at} needs a non-empty reason`;
  if (
    item.status === "confirmed" &&
    !FINDING_SEVERITIES.includes(item.severity as never)
  )
    return `${at} is confirmed and needs a severity of ${FINDING_SEVERITIES.join(" or ")}`;
  return undefined;
}

/** The error text for a list, settle or fix reply, or undefined when it fits. `phase` is `PR_REVIEW_LIST`,
 * `PR_REVIEW_SETTLE` or `PR_REVIEW_FIX`. */
export function prReviewShapeError(phase: string, value: unknown) {
  if (!isRecord(value)) return `${phase} reply must be a structured object`;
  if (phase === PR_REVIEW_LIST) {
    if (value.result === "blocked")
      return isText(value.blocker)
        ? undefined
        : 'a blocked review needs a non-empty "blocker"';
    if (value.result !== "reviewed")
      return `Unsupported review result: ${String(value.result)}; give "reviewed" or "blocked"`;
    if (!Array.isArray(value.findings))
      return "review findings must be an array";
    for (const [index, item] of value.findings.entries()) {
      const error = listedFindingError(item, index);
      if (error) return error;
    }
    return undefined;
  }
  if (phase === PR_REVIEW_SETTLE) {
    if (value.result !== "settled")
      return `Unsupported settle result: ${String(value.result)}; give "settled"`;
    if (!Array.isArray(value.outcomes))
      return "settle outcomes must be an array";
    // An answer is checked one by one in `settleOutcomes`: a malformed one costs only its own suspicion.
    return undefined;
  }
  if (value.result !== "fixed")
    return `Unsupported fix result: ${String(value.result)}; give "fixed"`;
  if (!Array.isArray(value.outcomes)) return "fix outcomes must be an array";
  for (const [index, item] of value.outcomes.entries()) {
    const error = fixOutcomeError(item, index);
    if (error) return error;
  }
  return undefined;
}

/** The findings of a list reply that passed `prReviewShapeError`. A required finding that is not confirmed is saved as
 * optional: only a confirmed one holds the pull request. */
export function listedFindings(value: Raw): ListedFinding[] {
  return (value.findings as Raw[]).map((item) => {
    const confirmed = item.confirmed === true;
    const finding: ListedFinding = {
      axis: item.axis as ListedFinding["axis"],
      title: String(item.title),
      path: String(item.path),
      line: typeof item.line === "number" ? item.line : null,
      body: String(item.body),
      severity:
        item.severity === "required" && confirmed ? "required" : "optional",
      confirmed,
    };
    if (isOneOf(MISTAKE_TYPES, item.mistakeType))
      finding.mistakeType = item.mistakeType;
    return finding;
  });
}

/** The findings the fix turn is asked about, in the order it numbers them. */
export const confirmedOf = (findings: readonly ListedFinding[]) =>
  findings.filter((finding) => finding.confirmed);

/** The findings the settle turn is asked about, in the order it numbers them. */
export const suspicionsOf = (findings: readonly ListedFinding[]) =>
  findings.filter((finding) => !finding.confirmed);

const numberedText = (
  findings: readonly ListedFinding[],
  numbers?: readonly number[],
) =>
  findings
    .map((finding, index) => {
      const place =
        finding.line === null
          ? finding.path
          : `${finding.path}:${finding.line}`;
      return `${numbers?.[index] ?? index + 1}. [${finding.severity}, ${finding.axis}] ${finding.title} (${place})\n${finding.body}`;
    })
    .join("\n\n");

/** The confirmed findings as the fix prompt shows them, numbered from 1. */
export const confirmedFindingsText = (findings: readonly ListedFinding[]) =>
  numberedText(confirmedOf(findings));

/** The confirmed findings of `findings` that carry the given numbers (as the fix prompt numbered them), each shown
 * under its own number. */
export const numberedFindingsText = (
  findings: readonly ListedFinding[],
  numbers: readonly number[],
) => {
  const confirmed = confirmedOf(findings);
  return numberedText(
    numbers.map((number) => confirmed[number - 1]!),
    numbers,
  );
};

/** The suspicions as the settle prompt shows them, in the form of the fix prompt, numbered from 1. */
export const suspicionsText = (findings: readonly ListedFinding[]) =>
  numberedText(suspicionsOf(findings));

/** The settle outcomes of a reply that passed `prReviewShapeError`. A malformed answer is skipped, so its suspicion has
 * none. A number is read once, the first well-formed time; a number that is not one of the `count` suspicions is
 * dropped, so the reply cannot add a finding. */
export function settleOutcomes(value: Raw, count: number) {
  const outcomes = new Map<number, SettleOutcome>();
  for (const [index, item] of (value.outcomes as Raw[]).entries()) {
    if (settleOutcomeError(item, index)) continue;
    const number = item.number as number;
    if (number > count || outcomes.has(number)) continue;
    outcomes.set(number, {
      number,
      status: item.status as SettleOutcome["status"],
      ...(item.status === "confirmed"
        ? { severity: item.severity as SettleOutcome["severity"] }
        : {}),
      reason: String(item.reason),
    });
  }
  return outcomes;
}

/** The findings once the settle turn has answered: a confirmed suspicion is a confirmed finding of the settle turn's
 * severity, every other suspicion stays as it was, and each one asked about keeps its answer. A suspicion with no answer
 * is `unanswered`. */
export function settleFindings(
  findings: readonly ListedFinding[],
  outcomes: ReadonlyMap<number, SettleOutcome>,
): ListedFinding[] {
  let number = 0;
  return findings.map((finding) => {
    if (finding.confirmed) return finding;
    number += 1;
    const outcome = outcomes.get(number);
    if (!outcome) return { ...finding, settle: { status: "unanswered" } };
    const settle = { status: outcome.status, reason: outcome.reason };
    return outcome.status === "confirmed"
      ? {
          ...finding,
          confirmed: true,
          severity: outcome.severity ?? "optional",
          settle,
        }
      : { ...finding, settle };
  });
}

/** The fix outcomes of a reply that passed `prReviewShapeError`. A number is read once, the first time; a number that is
 * not one of the `count` confirmed findings is dropped, so the reply cannot add a finding. */
export function fixOutcomes(value: Raw, count: number) {
  const outcomes = new Map<number, FixOutcome>();
  for (const item of value.outcomes as Raw[]) {
    const number = item.number as number;
    if (number > count || outcomes.has(number)) continue;
    outcomes.set(number, {
      number,
      status: item.status as FixOutcome["status"],
      ...(isText(item.reason) ? { reason: item.reason } : {}),
      ...(isText(item.commit) ? { commit: item.commit } : {}),
    });
  }
  return outcomes;
}

/** The pull request text the implement run's fix turn corrected: all three sections, as `renderPullRequestText` reads
 * them. */
export interface DescriptionFields {
  prSummary: string;
  prEvidence: string;
  prMergeDanger: string;
}

/** The pull request text fields of a fix reply, or undefined when it gives none of them (all `null` or absent). A reply
 * with some of the three comes back as it is, for the renderer to refuse. */
export function descriptionFieldsOf(
  value: Raw,
): Record<string, unknown> | undefined {
  const given = ["prSummary", "prEvidence", "prMergeDanger"].filter(
    (key) => value[key] !== undefined && value[key] !== null,
  );
  return given.length === 0
    ? undefined
    : {
        prSummary: value.prSummary,
        prEvidence: value.prEvidence,
        prMergeDanger: value.prMergeDanger,
      };
}

/** What became of the fix turn, for the findings it was asked about: its outcomes, or why it has none. */
export type FixReport =
  | {
      outcomes: Map<number, FixOutcome>;
      commits: readonly string[];
      // Set when the commits were discarded after the fix turn reported on its findings: a finding it reported fixed
      // stands unresolved with this reason, and one it left unresolved keeps its own.
      discarded?: string;
      // Commits dropped when the run kept the fix commits up to an earlier one: a finding whose commit is among them
      // stands unresolved with `droppedReason`.
      dropped?: readonly string[];
      droppedReason?: string;
      // The corrected pull request text the fix turn gave (the implement run's review, or a pull request review's of
      // text that is still the factory's own, ADR 0019), kept with the commits.
      description?: DescriptionFields;
      // Why the text it gave could not be used, even after one correction: the old description stays, and a finding
      // the turn fixed with no commit (a description-only fix) stands unresolved with this reason.
      descriptionFailure?: string;
    }
  | { failure: string };

// The kept commit a finding's commit names: the full id, or an abbreviation of at least 7 characters that only one kept
// commit starts with.
function keptCommit(named: string | undefined, kept: readonly string[]) {
  if (!named) return undefined;
  if (kept.includes(named)) return named;
  if (!/^[0-9a-f]{7,}$/iu.test(named)) return undefined;
  const lower = named.toLowerCase();
  const matches = kept.filter((commit) => commit.startsWith(lower));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Whether a finding reported fixed was fixed by the pull request text alone: it names no commit, and only an optional spec
 * finding can be about the description. A standards finding or a required one is fixed in code. */
export const isDescriptionFix = (
  finding: Pick<ListedFinding, "axis" | "severity">,
  outcome: Pick<FixOutcome, "commit">,
) =>
  !outcome.commit && finding.severity === "optional" && finding.axis === "spec";

// Why a finding reported fixed with no commit is not fixed.
const noCommitReason = (description: DescriptionFields | undefined) =>
  description
    ? "The fix turn made no commit for it, and corrected only the pull request description."
    : "The fix turn made no commit.";

/** The result of a pull request review: the first turn's prose as `details`, and each listed finding with its
 * disposition. A finding the fix turn did not fix is `unresolved` with a reason, whatever the cause. */
export function prReviewResult({
  prose,
  findings,
  fix,
  screenshotEvidence,
}: {
  prose: string;
  findings: readonly ListedFinding[];
  fix?: FixReport;
  // What the list turn reported of its screenshots; copied as it is, and read by `readReviewFindings`.
  screenshotEvidence?: unknown;
}) {
  let number = 0;
  const merged: ReviewFinding[] = findings.map((finding) => {
    const base = {
      axis: finding.axis,
      title: finding.title,
      path: finding.path,
      line: finding.line,
      body: finding.body,
      severity: finding.severity,
      confirmed: finding.confirmed,
      ...(finding.mistakeType ? { mistakeType: finding.mistakeType } : {}),
      ...(finding.settle ? { settle: finding.settle } : {}),
    };
    if (!finding.confirmed)
      return {
        ...base,
        disposition: "unresolved",
        reason: "Not confirmed by the review, so it was not fixed.",
      };
    number += 1;
    if (!fix)
      return { ...base, disposition: "unresolved", reason: "Not fixed." };
    if ("failure" in fix)
      return { ...base, disposition: "unresolved", reason: fix.failure };
    const outcome = fix.outcomes.get(number);
    if (!outcome)
      return {
        ...base,
        disposition: "unresolved",
        reason: "The fix turn did not report on it.",
      };
    if (outcome.status === "fixed" && fix.discarded)
      return { ...base, disposition: "unresolved", reason: fix.discarded };
    if (
      outcome.status === "fixed" &&
      fix.descriptionFailure &&
      !keptCommit(outcome.commit, fix.commits) &&
      // A required finding is never only about the description: with a fix commit it falls back to the last one.
      (finding.severity === "optional" || fix.commits.length === 0)
    )
      return {
        ...base,
        disposition: "unresolved",
        reason: fix.descriptionFailure,
      };
    const byDescription =
      fix.description !== undefined && isDescriptionFix(finding, outcome);
    if (outcome.status === "fixed" && fix.dropped?.length && !byDescription) {
      // Commits were dropped: a finding stays fixed only when its commit names a kept one, in full or by a prefix. One
      // that names no commit, or a commit that is not kept, falls back to the last fix commit, which was dropped.
      const kept = keptCommit(outcome.commit, fix.commits);
      if (!kept)
        return {
          ...base,
          disposition: "unresolved",
          reason: fix.droppedReason ?? "Its fix commit was dropped.",
        };
      return { ...base, disposition: "fixed", commit: kept };
    }
    // Only a description problem, which is always optional, can be fixed with no commit.
    if (
      outcome.status === "fixed" &&
      finding.severity === "required" &&
      fix.commits.length === 0
    )
      return {
        ...base,
        disposition: "unresolved",
        reason: noCommitReason(fix.description),
      };
    if (outcome.status === "fixed") {
      const commit =
        keptCommit(outcome.commit, fix.commits) ??
        (byDescription ? undefined : fix.commits.at(-1));
      if (!commit && !byDescription)
        return {
          ...base,
          disposition: "unresolved",
          reason: noCommitReason(fix.description),
        };
      return {
        ...base,
        disposition: "fixed",
        ...(commit ? { commit } : {}),
      };
    }
    return {
      ...base,
      disposition: "unresolved",
      reason: outcome.reason ?? "Not fixed.",
    };
  });
  return {
    result: "reviewed" as const,
    prReview: true as const,
    details: prose,
    findings: merged,
    ...(isRecord(screenshotEvidence) ? { screenshotEvidence } : {}),
    ...(fix && "description" in fix && fix.description ? fix.description : {}),
  };
}
