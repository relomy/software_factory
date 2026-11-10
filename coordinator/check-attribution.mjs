// Run checks and attribute failures.
//
// One question, answered from check results only (never from model text): was each failing check broken by
// this run, or already failing on the run's starting commit? A check that passes at the head is never
// re-run. If any fail, the checks are re-run on the starting commit exactly once, by the injected runner, and
// each failure is labelled:
//   introduced   passes (or is absent from the failures) on the starting commit, fails at the head
//   pre-existing fails on the starting commit too
//   unknown      no baseline result, with a reason: `baseline-error` (the re-run threw), `baseline-question` (it
//                asked a question), `no-baseline` (head is the starting commit) or `baseline-setup-failed` (setup
//                failed on the starting commit, so no check ran there); the evidence names the commit and cause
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
  const baseline = await baselineOutcome({ head, baseCommit, runner });
  return {
    ...checks,
    failures: findings.map((finding) => {
      const check = checkName(finding);
      return { check, finding, ...attribute(check, baseline) };
    }),
  };
}

// What the starting commit says about the failures: `{ names, setupFinding }` (the failing check names, and the
// `setup` finding when setup was what failed), or `{ unknown }` with the reason there is no usable baseline.
async function baselineOutcome({ head, baseCommit, runner }) {
  if (head === baseCommit)
    return { unknown: { reason: "no-baseline", evidence: { commit: head } } };
  let baseline;
  try {
    baseline = await runner.baseline(baseCommit);
  } catch (error) {
    return {
      unknown: {
        reason: "baseline-error",
        evidence: {
          commit: baseCommit,
          message: error instanceof Error ? error.message : String(error),
        },
      },
    };
  }
  if (baseline.result === "passed") return { names: new Set() };
  if (baseline.result !== "failed")
    return {
      unknown: {
        reason: "baseline-question",
        evidence: { commit: baseCommit },
      },
    };
  const findings = baseline.findings ?? [];
  return {
    names: new Set(findings.map(checkName)),
    commit: baseCommit,
    setupFinding: findings.find((finding) => checkName(finding) === "setup"),
  };
}

// The label, plus for `unknown` the reason and evidence. A failure that is not `setup` was not run on a baseline
// whose setup failed, so that baseline says nothing about it.
function attribute(check, baseline) {
  if (baseline.unknown) return { attribution: "unknown", ...baseline.unknown };
  if (baseline.names.has(check)) return { attribution: "pre-existing" };
  if (check !== "setup" && baseline.setupFinding !== undefined)
    return {
      attribution: "unknown",
      reason: "baseline-setup-failed",
      evidence: {
        commit: baseline.commit,
        ...setupEvidence(baseline.setupFinding),
      },
    };
  return { attribution: "introduced" };
}

// The command and how it failed, from the runner's `setup exited with code N: <command>` or
// `setup timed out after Nms: <command>` first line.
function setupEvidence(finding) {
  const line = finding.split("\n")[0];
  const exited = /^setup exited with code (\d+): (.*)$/u.exec(line);
  if (exited) return { command: exited[2], exitCode: Number(exited[1]) };
  const timedOut = /^setup timed out after (\d+)ms: (.*)$/u.exec(line);
  if (timedOut)
    return { command: timedOut[2], timedOutAfterMs: Number(timedOut[1]) };
  return { command: line };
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
