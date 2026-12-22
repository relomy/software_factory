// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
// The configured checks on a pull request review's fix commits (ADR 0019), through the run entry point: the coordinator
// runs them while the review phase is open and hands the runner the verdict; the fake runner repairs or discards the way
// the Sandcastle runner does. The operator sees the end status, what is pushed, the comment and the run record.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { describeCheckTimeout } from "./check-timeout.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import { runTask } from "./engine.ts";
import {
  commit,
  coordinatorIdentity,
  environment,
  fakeTracker,
  pullRequest,
  task,
} from "./pr-review-fixture.ts";
import type { FixChecksRecord } from "./review-fix-checks.ts";
import type { PhaseContext } from "./run-task-types.ts";
import type { SavedRun } from "./saved-run-resume.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const COMMAND = "npm run check";
const OUTPUT = `check-01 exited with code 1\n> ${COMMAND}\n> lint --max-warnings 0\nChecking files...\nsrc/a.ts uses 5170 tokens`;

interface Scenario {
  // The checks fail on the fix commit, or on every commit that is not the starting one.
  failFix?: boolean;
  // The review phase fails once with a network fault and is retried automatically in the same run, which keeps its saved
  // check attempts (a pull request review is never resumed or retried as a new run with the old record).
  retried?: boolean;
  // The repair turn makes a commit and the checks pass on it; `false` makes one that still fails.
  repair?: "passes" | "fails";
  timeout?: boolean;
  // The hook gate is on; `clean` finds no bypass on any head.
  hookGate?: boolean | "clean";
  // The review phase throws after the checks ran, with a failure no retry covers.
  throwAfterChecks?: boolean;
  // The checks on the fix commits fail with a network fault, in a run with a run repository whose task workspace the
  // fix commits moved on, as every sandcastle run has.
  networkFaultInChecks?: boolean;
  fixCommands?: boolean;
  // The fix turn makes a second commit; the checks pass on the first one, fail on the second and on the repair, and the
  // runner steps back to the first. The second commit's finding has this severity.
  stepsBack?: "required" | "optional";
}

async function run(scenario: Scenario) {
  const events: unknown[] = [];
  const comments: string[] = [];
  const records: FixChecksRecord[] = [];
  let ended: SavedRun | undefined;
  let saved: SavedRun | undefined;
  let thrown: unknown;
  let remoteHead = "";
  let fixCommit = "";
  let repairCommit = "";
  let laterCommit = "";
  const checked: string[] = [];
  // The heads the hook gate ran on.
  const gated: string[] = [];
  // The heads the checks were asked to run on as a baseline.
  const baselines: string[] = [];
  let reviewFaulted = false;
  // Whether each head's checks were asked not to close the workspace on a timeout.
  const keeping = new Map<string, boolean | undefined>();
  await environment(async (env) => {
    const runner = {
      async run(phase: string, context: PhaseContext) {
        if (phase === "checks") {
          const at = context.head ?? context.currentHead!;
          checked.push(at);
          if (context.baseline) baselines.push(at);
          else keeping.set(at, context.keepWorkspaceOnTimeout);
          if (scenario.networkFaultInChecks && at === fixCommit)
            throw Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
            });
          if (scenario.timeout && at === fixCommit) {
            throw Object.assign(new Error("Deterministic check timed out"), {
              timedOut: true,
              checkDiagnostic: {
                result: "error",
                head: at,
                attempt: 1,
                check: "check-01",
                reason: "limit",
                timedOut: true,
                limitMs: 300_000,
                command: COMMAND,
                skippedChecks: [],
                partialOutput: {
                  stdout: "unavailable",
                  stderr: "unavailable",
                  stdoutTruncated: false,
                },
              },
            });
          }
          const failing =
            at === env.prHead || (scenario.stepsBack && at === fixCommit)
              ? false
              : at === repairCommit
                ? scenario.repair === "fails"
                : scenario.failFix;
          return failing
            ? { result: "failed", findings: [OUTPUT] }
            : { result: "passed" };
        }
        if (scenario.retried && !reviewFaulted) {
          reviewFaulted = true;
          throw Object.assign(new Error("connection reset"), {
            code: "ECONNRESET",
          });
        }
        fixCommit = await commit(env.work, "fix.txt", "fix\n", "fix: dedup");
        const fixed = {
          axis: "spec",
          title: "Dedup is missing",
          path: "src/a.ts",
          line: 12,
          body: "Two identical requests create two comments.",
          severity: "required",
          confirmed: true,
          disposition: "fixed",
          commit: fixCommit,
        };
        const unfixed = {
          ...fixed,
          disposition: "unresolved",
          reason: "The fix commits failed the configured checks.",
          commit: undefined,
        };
        const result = (head: string, findings: object[]) => ({
          result: "reviewed",
          prReview: true,
          details: "I traced it.",
          head,
          reviewedHead: context.currentHead,
          findings,
        });
        if (scenario.stepsBack) {
          laterCommit = await commit(env.work, "b.txt", "b\n", "fix: names");
          const first = await context.checkFixes!(laterCommit);
          assert.equal(first.passed, false);
          repairCommit = await commit(env.work, "c.txt", "c\n", "fix: lint");
          const again = await context.checkFixes!(repairCommit);
          assert.ok(!again.passed && again.kind === "introduced");
          assert.ok((await context.checkFixes!(fixCommit)).passed);
          await context.recordFixChecks!({
            head: laterCommit,
            failure: again,
            repair: { ran: true, commit: repairCommit, passed: false },
            kept: true,
            steppedBack: {
              head: fixCommit,
              dropped: [laterCommit, repairCommit],
              checked: [{ commit: fixCommit, passed: true }],
            },
          });
          git(env.work, "reset", "-q", "--hard", fixCommit);
          return result(fixCommit, [
            fixed,
            {
              ...unfixed,
              title: "Names are unclear",
              severity: scenario.stepsBack,
              reason: "Its fix commit was dropped.",
            },
          ]);
        }
        const verdict = await context.checkFixes!(fixCommit);
        if (scenario.throwAfterChecks) throw new Error("The review broke");
        if (verdict.passed) return result(fixCommit, [fixed]);
        let record: FixChecksRecord;
        if (verdict.kind === "introduced" && scenario.repair) {
          repairCommit = await commit(
            env.work,
            "repair.txt",
            "repair\n",
            "fix: lint",
          );
          const again = await context.checkFixes!(repairCommit);
          record = {
            head: fixCommit,
            // The failure that remains, as the runner records it.
            failure: again.passed ? verdict : again,
            repair: { ran: true, commit: repairCommit, passed: again.passed },
            kept: again.passed,
          };
        } else
          record = {
            head: fixCommit,
            failure: verdict,
            repair: {
              ran: false,
              why:
                verdict.kind === "introduced"
                  ? "too-little-time"
                  : verdict.kind,
            },
            kept: false,
          };
        records.push(record);
        await context.recordFixChecks!(record);
        if (record.kept) return result(repairCommit, [fixed]);
        git(env.work, "reset", "-q", "--hard", env.prHead);
        return result(env.prHead, [unfixed]);
      },
    };
    const start = () =>
      runTask(task, runner, env.stateDirectory, {
        coordinatorIdentity,
        ...(scenario.fixCommands
          ? { executionConfig: { checkCommands: [COMMAND] } }
          : {}),
        reviewPullRequest: pullRequest(env.prHead, env.comparisonFor()),
        ...(scenario.networkFaultInChecks
          ? {
              inspectTaskWorkspace: () => ({
                head: git(env.work, "rev-parse", "HEAD"),
                dirty: false,
              }),
              async initializeRunRepository({
                startingCommit,
                record,
              }: {
                startingCommit: string;
                record: (metadata: Record<string, unknown>) => Promise<unknown>;
              }) {
                await record({
                  version: 1,
                  // A real repository: the pre-checks refusal lists the changed files there.
                  repositoryPath: env.work,
                  currentHead: startingCommit,
                  status: "initialized",
                });
              },
            }
          : {}),
        ...(scenario.hookGate
          ? {
              async hookGate({ head }: { head: string }) {
                gated.push(head);
                const detected =
                  scenario.hookGate === "clean" ? false : head !== env.prHead;
                return {
                  detected,
                  evidence: detected ? ["a commit skipped the hooks"] : [],
                  hookChanges: [],
                };
              },
            }
          : {}),
        publication: {
          git: directPushPublisher({
            secrets: () => [],
            repositoryPath: env.work,
          }),
          tracker: fakeTracker(events, comments),
        },
      } as never);
    try {
      ended = await start();
    } catch (error) {
      thrown = error;
    }
    remoteHead = git(env.remote, "rev-parse", "refs/heads/factory/original");
    saved = JSON.parse(
      await readFile(join(env.stateDirectory, `${task.id}.json`), "utf8"),
    ) as SavedRun;
  }).catch((error: unknown) => {
    thrown ??= error;
  });
  return {
    state: ended!,
    saved: saved!,
    thrown,
    events,
    comments,
    records,
    checked,
    gated,
    baselines,
    keeping,
    remoteHead,
    fixCommit,
    repairCommit,
    laterCommit,
  };
}

const scenario = (extra: Scenario) => ({ fixCommands: true, ...extra });

test("fix commits whose checks failed because of them, repaired once, are pushed with the repair commit named in one line", async () => {
  const done = await run(scenario({ failFix: true, repair: "passes" }));
  assert.equal(done.state.status, "human-review");
  assert.equal(done.remoteHead, done.repairCommit);
  assert.equal(done.state.currentHead, done.repairCommit);
  assert.match(
    done.comments[0]!,
    new RegExp(
      `The fixes first failed \`${COMMAND}\`; the review repaired them in ${done.repairCommit.slice(0, 7)}\\.`,
    ),
  );
  assert.match(done.comments[0]!, /Fixed by the review/);
  assert.equal(
    done.checked.filter((at) => at === done.repairCommit).length,
    1,
    "the final checks do not run again on the repaired head",
  );
  const event = done.state.events.find(
    ({ type }) => type === "review-fix-checks",
  ) as Record<string, unknown>;
  assert.equal(event.kept, true);
  assert.equal(event.check, "check-01");
  assert.equal(event.command, COMMAND);
  assert.deepEqual(event.repair, {
    ran: true,
    commit: done.repairCommit,
    passed: true,
  });
});

test("fix commits whose checks still fail after the one repair are discarded, with the first error line in the comment", async () => {
  const done = await run(scenario({ failFix: true, repair: "fails" }));
  assert.equal(done.state.status, "needs-human");
  assert.equal(done.state.reasonKind, "unresolved-findings");
  assert.equal(done.remoteHead, done.state.currentHead);
  assert.equal(
    done.state.events.some(({ type }) => type === "review-fixes-discarded"),
    true,
  );
  assert.match(
    done.comments[0]!,
    new RegExp(
      `Fixes discarded: \`${COMMAND}\` still failed after one repair\\. src/a\\.ts uses 5170 tokens`,
    ),
  );
  assert.doesNotMatch(done.comments[0]!, /Fixed by the review/);
});

for (const severity of ["optional", "required"] as const)
  test(`a step back pushes the kept fix commit with no second check, and a dropped ${severity} finding ${severity === "required" ? "holds" : "does not hold"} the pull request`, async () => {
    const done = await run(
      scenario({ failFix: true, repair: "fails", stepsBack: severity }),
    );
    assert.equal(done.thrown, undefined);
    assert.equal(
      done.state.status,
      severity === "required" ? "needs-human" : "human-review",
    );
    assert.equal(done.remoteHead, done.fixCommit);
    assert.equal(done.state.currentHead, done.fixCommit);
    assert.equal(
      done.checked.filter((at) => at === done.fixCommit).length,
      1,
      "the kept head is not checked again",
    );
    const comment = done.comments[0]!;
    assert.match(
      comment,
      new RegExp(
        `Kept the fixes up to ${done.fixCommit.slice(0, 7)} and dropped the later ones: \`${COMMAND}\` still failed after one repair\\. src/a\\.ts uses 5170 tokens`,
      ),
    );
    assert.match(comment, new RegExp(`Dedup is missing.*${done.fixCommit}`));
    assert.match(comment, /Names are unclear.*Its fix commit was dropped/);
    assert.doesNotMatch(comment, /Fixes discarded/);
    const event = done.state.events.find(
      ({ type }) => type === "review-fix-checks",
    ) as Record<string, unknown>;
    assert.deepEqual(event.steppedBack, {
      head: done.fixCommit,
      dropped: [done.laterCommit, done.repairCommit],
      checked: [{ commit: done.fixCommit, passed: true }],
    });
    assert.equal(
      done.state.events.some(({ type }) => type === "review-fixes-discarded"),
      false,
    );
  });

for (const retried of [false, true])
  test(`a failure on the fix commits of a ${retried ? "review phase retried in the same" : "fresh"} run is attributed from the passing checks at the starting commit, with no baseline run`, async () => {
    const done = await run(
      scenario({ failFix: true, repair: "passes", retried }),
    );
    assert.equal(done.thrown, undefined);
    assert.equal(done.state.status, "human-review");
    assert.deepEqual(done.baselines, []);
    assert.equal(done.records[0]!.failure.kind, "introduced");
    const failed = done.saved.checkAttempts.find(
      ({ head }) => head === done.fixCommit,
    );
    assert.deepEqual(failed?.attribution, [
      { check: "check-01", attribution: "introduced" },
    ]);
    assert.equal(done.saved.automaticRetries?.length ?? 0, retried ? 1 : 0);
  });

test("a check that times out discards the fixes, still posts the finished review, and does not end the run failed", async () => {
  const done = await run(scenario({ timeout: true }));
  assert.equal(done.thrown, undefined);
  assert.equal(done.state.status, "needs-human");
  assert.equal(done.comments.length, 1);
  assert.equal(done.remoteHead, done.state.currentHead);
  assert.match(
    done.comments[0]!,
    new RegExp(
      `Fixes discarded: \`${COMMAND}\` ran longer than its 5-minute limit\\.`,
    ),
  );
  assert.equal(done.records[0]!.failure.kind, "timeout");
  // The run did not end failed, so no report says it did.
  assert.equal(describeCheckTimeout(done.state), null);
});

test("only the checks inside the review phase are asked to leave the workspace open on a timeout", async () => {
  const done = await run(scenario({ failFix: true, repair: "passes" }));
  const asked = (head: string) => done.keeping.get(head);
  assert.equal(asked(done.fixCommit), true);
  assert.equal(asked(done.repairCommit), true);
  const before = [...done.keeping.keys()].find(
    (head) => head !== done.fixCommit && head !== done.repairCommit,
  )!;
  assert.equal(asked(before), undefined, "the checks before the review");
});

test("a Hook gate failure discards the fixes with no repair", async () => {
  const done = await run(scenario({ hookGate: true, repair: "passes" }));
  assert.equal(done.records[0]!.failure.kind, "hook-gate");
  assert.equal(done.records[0]!.repair.ran, false);
  assert.match(
    done.comments[0]!,
    /Fixes discarded: a commit skipped the repository's hooks\./,
  );
  assert.equal(done.remoteHead, done.state.currentHead);
});

test("a repair whose commit fails the Hook gate is discarded with the hook gate line, not a failed check", async () => {
  const done = await run(
    scenario({ failFix: true, hookGate: true, repair: "passes" }),
  );
  assert.equal(done.records[0]!.repair.ran, true);
  assert.equal(done.records[0]!.failure.kind, "hook-gate");
  assert.match(
    done.comments[0]!,
    /Fixes discarded: a commit skipped the repository's hooks\./,
  );
  assert.doesNotMatch(done.comments[0]!, /still failed after one repair/);
  assert.equal(done.remoteHead, done.state.currentHead);
});

test("the command falls back to the check's name when the run records no configured command", async () => {
  const done = await run({ failFix: true, repair: "fails" });
  assert.match(
    done.comments[0]!,
    /Fixes discarded: `check-01` still failed after one repair\./,
  );
});

test("checks that pass on the fix commits leave no record and no line in the comment", async () => {
  const done = await run(scenario({}));
  assert.equal(done.state.status, "human-review");
  assert.deepEqual(done.records, []);
  assert.doesNotMatch(done.comments[0]!, /Fixes discarded|repaired them/);
  assert.equal(
    done.state.events.some(({ type }) => type === "review-fix-checks"),
    false,
  );
});

test("the nested checks leave the review as the failed phase, the last history entry and the retry count as they were", async () => {
  const done = await run(scenario({ throwAfterChecks: true }));
  assert.match(String(done.thrown), /The review broke/);
  assert.equal(done.saved.status, "failed");
  assert.equal(done.saved.failedPhase, "review");
  assert.equal(done.saved.history.at(-1)?.phase, "review");
  assert.equal(done.saved.history.at(-1)?.status, "failed");
  assert.equal(done.saved.automaticRetries, undefined);
  assert.equal(
    done.saved.history.filter(({ phase }) => phase === "checks").length,
    2,
    "the pre-review checks and the fix commits' checks",
  );
});

test("fix commits kept after a clean hook gate are not gated again, and the run records the clean result", async () => {
  const done = await run(scenario({ hookGate: "clean" }));
  assert.equal(done.state.status, "human-review");
  assert.deepEqual(done.gated, [done.state.startingCommit, done.fixCommit]);
  assert.equal(done.saved.hookBypass?.detected, false);
});

test("fix commits discarded for a hook gate failure leave no detected bypass in a run whose head is clean", async () => {
  const done = await run(scenario({ hookGate: true }));
  assert.equal(done.records[0]!.failure.kind, "hook-gate");
  assert.equal(done.state.currentHead, done.state.startingCommit);
  assert.notEqual(done.saved.hookBypass?.detected, true);
});

test("a network fault thrown by the checks on the fix commits is not retried, once the fix commits exist: the run fails with the review as the failed phase", async () => {
  const done = await run(scenario({ networkFaultInChecks: true }));
  assert.match(String(done.thrown), /ECONNRESET/);
  assert.equal(done.saved.status, "failed");
  assert.equal(done.saved.failedPhase, "review");
  assert.equal(done.saved.automaticRetries, undefined);
  assert.equal(
    done.saved.history.filter(({ phase }) => phase === "review").length,
    1,
  );
});
