// The handoff tier of an implement run's `human-review` end (GLOSSARY.md): how closely the operator needs to read its
// pull request. `handoffTier` holds every rule; `runHandoff` reads the facts from the saved run. Both are pure.
// Checks results and findings are not inputs: every `human-review` end already has passing checks.
import { matchesGlob } from "node:path";
import { neutralizeMarkers } from "./markers.ts";
import type { ChangedFile } from "./publication.ts";
import { reviewerChangeText } from "./reviewer-change.ts";

/** What the rules read about a run. An absent fact is one the run cannot supply. */
export interface HandoffFacts {
  verdictReadable?: boolean;
  reviewerCommitted?: boolean;
  // What the reviewer's commits changed, as the reason words it. Absent when it cannot be read.
  reviewerChange?: string;
  changedFiles?: readonly ChangedFile[];
}

export interface HandoffConfig {
  /** A change of this many added plus deleted lines, or more, is `full-review`. */
  lineLimit: number;
  /** A change touching only paths these globs match is not held to the line limit. Empty turns that off. */
  lintConfigPaths: string[];
  /** Globs the repository adds to the built-in sensitive paths. */
  sensitivePaths: string[];
}

export const DEFAULT_HANDOFF_CONFIG: HandoffConfig = {
  lineLimit: 50,
  lintConfigPaths: [],
  sensitivePaths: [],
};

export interface Handoff {
  tier: "fast-lane" | "full-review";
  reasons: string[];
}

/** The tier as a run saves and reports it, with the head it was computed for. */
export type RunHandoff = Handoff & { head: string };

type CountedFile = Extract<ChangedFile, { added: number }>;

// A repository adds to these and cannot remove one.
const SENSITIVE_PATHS = [
  ".github/workflows/**",
  "coordinator/prompts/**",
  "docs/adr/**",
  "GLOSSARY.md",
  // Nested agent instructions steer agents too.
  "**/AGENTS.md",
  "**/CLAUDE.md",
  ".factory.json",
];

// A glob matches a whole repository path, and its `*` and `**` match dot files too, which `path.matchesGlob` alone
// would skip: a dot is only ever literal in a glob, so both sides swap it for a character with no special treatment.
const undotted = (value: string) => value.replaceAll(".", "\u{E000}");
const matchesAny = (path: string, patterns: readonly string[]) =>
  patterns.some((pattern) => matchesGlob(undotted(path), undotted(pattern)));

// A path comes from the model's commits and reaches the report: one line, and no factory marker.
const shown = (files: readonly ChangedFile[]) =>
  neutralizeMarkers(
    files.map(({ path }) => path.replaceAll(/\p{Cc}/gu, " ")).join(", "),
  );

function blockers(
  {
    verdictReadable,
    reviewerCommitted,
    reviewerChange,
    changedFiles,
  }: HandoffFacts,
  sensitivePaths: readonly string[],
) {
  const reasons: string[] = [];
  if (verdictReadable === undefined)
    reasons.push("whether the review verdict is readable is unknown");
  else if (!verdictReadable)
    reasons.push("there is no readable review verdict");
  if (reviewerCommitted === undefined)
    reasons.push("whether the reviewer committed is unknown");
  else if (reviewerCommitted)
    reasons.push(
      reviewerChange
        ? `the reviewer committed a change: ${reviewerChange}`
        : "the reviewer committed a change",
    );
  if (!changedFiles) return [...reasons, "the changed files are unknown"];
  const binary = changedFiles.filter((file) => "binary" in file);
  if (binary.length > 0) reasons.push(`binary change: ${shown(binary)}`);
  const sensitive = changedFiles.filter(({ path }) =>
    matchesAny(path, [...SENSITIVE_PATHS, ...sensitivePaths]),
  );
  if (sensitive.length > 0)
    reasons.push(`sensitive path changed: ${shown(sensitive)}`);
  return reasons;
}

export function handoffTier(
  facts: HandoffFacts,
  { lineLimit, lintConfigPaths, sensitivePaths }: HandoffConfig,
): Handoff {
  const reasons = blockers(facts, sensitivePaths);
  if (reasons.length > 0) return { tier: "full-review", reasons };
  // `blockers` returned a reason for any binary file and for unknown files, so every file here has its counts.
  const changed = facts.changedFiles as readonly CountedFile[];
  const lines = changed.reduce(
    (total, file) => total + file.added + file.deleted,
    0,
  );
  const underLimit = lines < lineLimit;
  // The lint/config exception waives only the limit, and only when every changed path matches.
  const lintOnly = changed.every(({ path }) =>
    matchesAny(path, lintConfigPaths),
  );
  if (!underLimit && !lintOnly)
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
      underLimit
        ? `${lines} changed lines, under the limit of ${lineLimit}`
        : `${lines} changed lines, but every changed path is lint/config-only`,
    ],
  };
}

/** The saved run as the facts are read from it. The diff is read leniently: a malformed one is an unknown fact. */
export interface HandoffRun {
  currentHead: string;
  reviewedHeads: { head: string; resultHead?: string }[];
  history: { phase: string; modelWork?: { head?: string | null } | null }[];
  events: { type: string }[];
  unreadableReview?: unknown;
  publishedChanges?: unknown;
  // The diff of each review that committed, saved when the review ended.
  reviewerChanges?: unknown;
  publication?: unknown;
  // The rules saved when the run started (checked where a saved run is read back). A run that saved none, having
  // read no .factory.json or predating them, has the defaults.
  executionConfig?: object;
}

// A review's commit is recorded on the reviewed head, or on the phase's entry when the phase then failed. After an
// interruption the run repository may hold a commit no record names.
function reviewerCommitOf({ reviewedHeads, history, events }: HandoffRun) {
  if (
    reviewedHeads.some(
      ({ head, resultHead }) => resultHead && resultHead !== head,
    ) ||
    history.some(
      (entry) => entry.phase === "review" && Boolean(entry.modelWork?.head),
    )
  )
    return true;
  return events.some((event) => event.type === "head-reconciled")
    ? undefined
    : false;
}

const isLineCount = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 0;

function isChangedFile(value: unknown) {
  const file = value as Record<string, unknown> | null;
  if (typeof file?.path !== "string") return false;
  return "binary" in file
    ? file.binary === true
    : isLineCount(file.added) && isLineCount(file.deleted);
}

// The diff saved at publication describes one commit; for any other head it is unknown.
function publishedFiles({ publishedChanges, currentHead }: HandoffRun) {
  const saved = publishedChanges as
    | { head?: unknown; files?: unknown }
    | null
    | undefined;
  return saved?.head === currentHead &&
    Array.isArray(saved.files) &&
    saved.files.every(isChangedFile)
    ? (saved.files as ChangedFile[])
    : undefined;
}

const savedRules = ({ executionConfig }: HandoffRun) => {
  const saved: { handoff?: HandoffConfig } | undefined = executionConfig;
  return saved?.handoff;
};

/** The handoff to save for an implement run that ends `human-review`, with the head it was computed for. */
export function runHandoff(run: HandoffRun): RunHandoff {
  return {
    ...handoffTier(
      {
        verdictReadable: !run.unreadableReview && run.reviewedHeads.length > 0,
        reviewerCommitted: reviewerCommitOf(run),
        reviewerChange: reviewerChangeText(run),
        changedFiles: publishedFiles(run),
      },
      savedRules(run) ?? DEFAULT_HANDOFF_CONFIG,
    ),
    head: run.currentHead,
  };
}
