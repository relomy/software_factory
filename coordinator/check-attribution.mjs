// Run checks and attribute failures.
//
// One question, answered from check results only (never from model text): was each failing check broken by
// this run, or already failing on the run's starting commit? A check that passes at the head is never
// re-run. If any fail, the checks are re-run on the starting commit exactly once, by the injected runner, and
// each failure is labelled:
//   introduced   passes (or is absent from the failures) on the starting commit, fails at the head
//   pre-existing fails on the starting commit too
//   unknown      no baseline result: the re-run threw or asked a question, or head is the starting commit
// Only `introduced` failures go to correction. A run left with only `pre-existing` or `unknown` failures ends
// checks-failed: name-level attribution can hide a new break inside an already-failing check, so those runs
// are never published.
//
// Seam: `runner.head(commit)` and `runner.baseline(commit)` each resolve to a checks result
// ({ result: "passed" | "failed" | "question", findings, ... }). The engine adapts its phase runner (the
// Sandcastle runner and the fixture runner both implement it) to this.
//
// Setup is one pseudo-check named `setup`: when it fails, no check runs, so the result has a single `setup`
// finding. Limit: a failure is identified by its check name (`check-NN` or `setup`, the prefix the runner puts on
// each finding; other findings are identified by their full text). A check that fails differently on both commits is
// labelled pre-existing.
export async function runChecksAndAttribute({ head, baseCommit }, { runner }) {
  const checks = await runner.head(head);
  if (checks.result !== "failed") return { ...checks, failures: [] };

  const findings = checks.findings?.length
    ? checks.findings
    : ["checks failed with no findings"];
  const baselineFailures = await baselineFailureNames({
    head,
    baseCommit,
    runner,
  });
  return {
    ...checks,
    failures: findings.map((finding) => {
      const check = checkName(finding);
      return {
        check,
        finding,
        attribution: attribute(check, baselineFailures),
      };
    }),
  };
}

// The set of failing check names on the starting commit, or undefined when there is no usable baseline.
async function baselineFailureNames({ head, baseCommit, runner }) {
  if (head === baseCommit) return undefined;
  try {
    const baseline = await runner.baseline(baseCommit);
    if (baseline.result === "passed") return new Set();
    if (baseline.result !== "failed") return undefined;
    return new Set((baseline.findings ?? []).map(checkName));
  } catch {
    return undefined;
  }
}

// A failure that is not `setup` was not run on a baseline whose setup failed, so that baseline says nothing
// about it.
function attribute(check, baselineFailures) {
  if (baselineFailures === undefined) return "unknown";
  if (baselineFailures.has(check)) return "pre-existing";
  if (check !== "setup" && baselineFailures.has("setup")) return "unknown";
  return "introduced";
}

function checkName(finding) {
  return /^(?:check-\d+|setup)(?![\w-])/u.exec(finding)?.[0] ?? finding;
}

// The single correction decision: it depends only on the attributed checks result and the hook-gate result.
// Returns `{ findings }` (labelled, for the correction prompt) when something introduced or a hook-gate
// failure needs fixing, otherwise null. Pre-existing and unknown failures alone never request correction;
// they ride along as labelled context when a correction happens anyway.
export function correctionRequest({ checks, hookBypass }) {
  const failures = checks?.failures ?? [];
  const hookFailed = hookBypass?.detected === true;
  const needsWork = failures.some(
    (failure) => failure.attribution === "introduced"
  );
  if (!needsWork && !hookFailed) return null;
  return {
    findings: [
      ...failures.map(
        (failure) => `[${failure.attribution}] ${failure.finding}`
      ),
      ...(hookFailed
        ? hookBypass.evidence.map((item) => `[hook gate] ${item}`)
        : []),
    ],
  };
}
