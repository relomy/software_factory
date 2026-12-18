// Run checks and attribute failures.
//
// One question, answered from check results only (never from model text): was each failing check broken by
// this run, or already failing on the run's starting commit? A check that passes at the head is never
// re-run. If any fail, the checks are re-run on the starting commit exactly once, by the injected runner, and
// each failure is labelled:
//   introduced   passes (or is absent from the failures) on the starting commit, fails at the head
//   pre-existing fails on the starting commit too
//   unknown      no baseline result, with a reason: `baseline-error` (the re-run threw), `no-baseline` (head is the
//                starting commit) or `baseline-setup-failed` (setup failed on the starting commit, so no check ran
//                there); the evidence names the commit and cause
// Only `introduced` failures go to correction. A run left with only `pre-existing` or `unknown` failures ends
// checks-failed: name-level attribution can hide a new break inside an already-failing check, so those runs
// are never published.
//
// Seam: `runner.head(commit)` and `runner.baseline(commit)` each resolve to a checks result
// ({ result: "passed" | "failed", findings, ... }). The engine adapts its phase runner (the
// Sandcastle runner and the fixture runner both implement it) to this.
//
// Setup is one pseudo-check named `setup`: when it fails, no check runs, so the result has a single `setup`
// finding. Limit: a failure is identified by its check name (`check-NN` or `setup`, the prefix the runner puts on
// each finding; other findings are identified by their full text). A check that fails differently on both commits is
// labelled pre-existing.
import { sourceGitChangesFrom } from "./source-git-guard.ts";
import { errorMessageText } from "./error-output.ts";

interface SetupFailure {
  command?: unknown;
  exitCode?: unknown;
  timedOut?: boolean;
  timeoutMs?: unknown;
}

interface ChecksResult {
  result?: string;
  findings?: string[];
  setupFailure?: SetupFailure;
}

interface Runner {
  head: (commit: string) => Promise<ChecksResult>;
  baseline: (commit: string) => Promise<ChecksResult>;
}

interface Baseline {
  unknown?: { reason: string; evidence: Record<string, unknown> };
  names?: Set<string>;
  commit?: string;
  setupFailure?: SetupFailure;
}

export async function runChecksAndAttribute(
  { head, baseCommit }: { head: string; baseCommit: string },
  { runner }: { runner: Runner },
) {
  const checks = await runner.head(head);
  if (checks.result !== "failed") return { ...checks, failures: [] };

  const findings = checks.findings?.length
    ? checks.findings
    : ["checks failed with no findings"];
  const baseline = await baselineOutcome({ head, baseCommit, runner });
  return {
    ...checks,
    failures: findings.map((finding: string) =>
      attributeFailure(checkName(finding), finding, baseline),
    ),
  };
}

// What the starting commit says about the failures: `{ names, setupFailure }` (the failing check names, and the
// structured setup failure when setup was what failed), or `{ unknown }` with the reason there is no usable baseline.
async function baselineOutcome({
  head,
  baseCommit,
  runner,
}: {
  head: string;
  baseCommit: string;
  runner: Runner;
}): Promise<Baseline> {
  if (head === baseCommit)
    return { unknown: { reason: "no-baseline", evidence: { commit: head } } };
  let baseline: ChecksResult;
  try {
    baseline = await runner.baseline(baseCommit);
  } catch (error) {
    if (sourceGitChangesFrom(error)) throw error;
    return {
      unknown: {
        reason: "baseline-error",
        evidence: {
          commit: baseCommit,
          message: errorMessageText(error),
        },
      },
    };
  }
  if (baseline.result === "passed") return { names: new Set() };
  // Checks pass or fail. Anything else is a runner bug, refused as the engine refuses a malformed head result.
  if (baseline.result !== "failed")
    throw new Error(`Unsupported checks result: ${baseline.result}`);
  const findings = baseline.findings ?? [];
  return {
    names: new Set(findings.map(checkName)),
    commit: baseCommit,
    setupFailure: baseline.setupFailure,
  };
}

// The label, plus for `unknown` the reason and evidence. A failure that is not `setup` was not run on a baseline
// whose setup failed, so that baseline says nothing about it.
function attributeFailure(check: string, finding: string, baseline: Baseline) {
  if (baseline.unknown)
    return {
      check,
      finding,
      attribution: "unknown",
      ...baseline.unknown,
    };
  if (baseline.names!.has(check))
    return { check, finding, attribution: "pre-existing" };
  if (check !== "setup" && baseline.setupFailure !== undefined)
    return {
      check,
      finding,
      attribution: "unknown",
      reason: "baseline-setup-failed",
      evidence: {
        commit: baseline.commit,
        ...setupEvidence(baseline.setupFailure),
      },
    };
  return { check, finding, attribution: "introduced" };
}

// The setup command and how it failed, from the structured `setupFailure` the runner returns with the result.
function setupEvidence({
  command,
  exitCode,
  timedOut,
  timeoutMs,
}: SetupFailure) {
  return timedOut
    ? { command, timedOutAfterMs: timeoutMs }
    : { command, exitCode };
}

function checkName(finding: string) {
  return /^(?:check-\d+|setup)(?![\w-])/u.exec(finding)?.[0] ?? finding;
}

// The single correction decision: it depends only on the attributed checks result and the hook-gate result.
// Returns `{ findings }` (labelled, for the correction prompt) when something introduced or a hook-gate
// failure needs fixing, otherwise null. Pre-existing and unknown failures alone never request correction;
// they ride along as labelled context when a correction happens anyway.
// `hookBypass` is absent before the hook gate has run.
export function correctionRequest({
  checks,
  hookBypass,
}: {
  checks?: {
    failures?: {
      attribution?: string;
      finding?: string;
      [field: string]: unknown;
    }[];
    [field: string]: unknown;
  } | null;
  hookBypass?: { detected?: boolean; evidence: string[] };
}) {
  const failures = checks?.failures ?? [];
  const hookFailed = hookBypass?.detected === true;
  const needsWork = failures.some(
    (failure) => failure.attribution === "introduced",
  );
  if (!needsWork && !hookFailed) return null;
  return {
    findings: [
      ...failures.map(
        (failure) => `[${failure.attribution}] ${failure.finding}`,
      ),
      ...(hookFailed
        ? hookBypass.evidence.map((item) => `[hook gate] ${item}`)
        : []),
    ],
  };
}
