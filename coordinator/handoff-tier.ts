// The handoff tier of an implement run's `human-review` end (GLOSSARY.md): how closely the operator needs to read its
// pull request. `handoffTier` holds every rule; `runHandoff` reads the facts from the saved run. Both are pure.
// Checks results and findings are not inputs: every `human-review` end already has passing checks.
import { neutralizeMarkers } from "./markers.ts";
import type { ChangedFile } from "./publication.ts";

/** What the rules read about a run. An absent fact is one the run cannot supply. */
export interface HandoffFacts {
  verdictReadable?: boolean;
  reviewerCommitted?: boolean;
  changedFiles?: readonly ChangedFile[];
}

export interface HandoffConfig {
  /** A change of this many added plus deleted lines, or more, is `full-review`. */
  lineLimit: number;
}

export const DEFAULT_HANDOFF_CONFIG: HandoffConfig = { lineLimit: 50 };

export interface Handoff {
  tier: "fast-lane" | "full-review";
  reasons: string[];
}

// A repository cannot remove one. A trailing `/**` is everything below the folder, dot files included, which
// `path.matchesGlob` would skip.
const SENSITIVE_PATHS = [
  ".github/workflows/**",
  "coordinator/prompts/**",
  "docs/adr/**",
  "GLOSSARY.md",
  "AGENTS.md",
  "CLAUDE.md",
  ".factory.json",
];

function isSensitive(path: string) {
  return SENSITIVE_PATHS.some((pattern) =>
    pattern.endsWith("/**")
      ? path.startsWith(pattern.slice(0, -2))
      : path === pattern
  );
}

// A path comes from the model's commits and reaches the report: one line, and no factory marker.
const shown = (files: readonly ChangedFile[]) =>
  neutralizeMarkers(
    files.map(({ path }) => path.replaceAll(/\p{Cc}/gu, " ")).join(", ")
  );

function blockers({
  verdictReadable,
  reviewerCommitted,
  changedFiles,
}: HandoffFacts) {
  const reasons: string[] = [];
  if (verdictReadable === undefined)
    reasons.push("whether the review verdict is readable is unknown");
  else if (!verdictReadable)
    reasons.push("there is no readable review verdict");
  if (reviewerCommitted === undefined)
    reasons.push("whether the reviewer committed is unknown");
  else if (reviewerCommitted) reasons.push("the reviewer committed a change");
  if (!changedFiles) return [...reasons, "the changed files are unknown"];
  const binary = changedFiles.filter((file) => "binary" in file);
  if (binary.length > 0) reasons.push(`binary change: ${shown(binary)}`);
  const sensitive = changedFiles.filter(({ path }) => isSensitive(path));
  if (sensitive.length > 0)
    reasons.push(`sensitive path changed: ${shown(sensitive)}`);
  return reasons;
}

export function handoffTier(
  facts: HandoffFacts,
  { lineLimit }: HandoffConfig
): Handoff {
  const reasons = blockers(facts);
  if (reasons.length > 0) return { tier: "full-review", reasons };
  const lines = facts.changedFiles!.reduce(
    (total, file) =>
      "binary" in file ? total : total + file.added + file.deleted,
    0
  );
  if (lines >= lineLimit)
    return {
      tier: "full-review",
      reasons: [`${lines} changed lines, not under the limit of ${lineLimit}`],
    };
  return {
    tier: "fast-lane",
    reasons: [
      "the review verdict is readable",
      "the reviewer committed nothing",
      "no changed path is sensitive or binary",
      `${lines} changed lines, under the limit of ${lineLimit}`,
    ],
  };
}

/** The saved run as the facts are read from it. The diff is read leniently: a malformed one is an unknown fact. */
export interface HandoffRun {
  currentHead: string;
  reviewedHeads: { head: string; resultHead?: string }[];
  history: { phase: string; modelWork?: unknown }[];
  events: { type: string }[];
  unreadableReview?: unknown;
  publishedChanges?: unknown;
}

// A review's commit is recorded on the reviewed head, or on the phase's entry when the phase then failed. After an
// interruption the run repository may hold a commit no record names.
function reviewerCommitOf({ reviewedHeads, history, events }: HandoffRun) {
  if (
    reviewedHeads.some(
      ({ head, resultHead }) => resultHead && resultHead !== head
    ) ||
    history.some(
      (entry) =>
        entry.phase === "review" &&
        Boolean((entry.modelWork as { head?: string } | undefined)?.head)
    )
  )
    return true;
  return events.some((event) => event.type === "head-reconciled")
    ? undefined
    : false;
}

function isChangedFile(value: unknown) {
  const file = value as Record<string, unknown> | null;
  return (
    typeof file?.path === "string" &&
    (file.binary === true ||
      (Number.isInteger(file.added) && Number.isInteger(file.deleted)))
  );
}

// The diff saved at publication describes one commit; for any other head it is unknown.
function publishedFiles({ publishedChanges, currentHead }: HandoffRun) {
  const saved = publishedChanges as
    { head?: unknown; files?: unknown } | null | undefined;
  return saved?.head === currentHead &&
    Array.isArray(saved.files) &&
    saved.files.every(isChangedFile)
    ? (saved.files as ChangedFile[])
    : undefined;
}

/** The handoff to save for an implement run that ends `human-review`, with the head it was computed for. */
export function runHandoff(run: HandoffRun) {
  return {
    ...handoffTier(
      {
        verdictReadable: !run.unreadableReview && run.reviewedHeads.length > 0,
        reviewerCommitted: reviewerCommitOf(run),
        changedFiles: publishedFiles(run),
      },
      DEFAULT_HANDOFF_CONFIG
    ),
    head: run.currentHead,
  };
}
