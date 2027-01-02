// The report of an Implement or Review run that SIGINT or SIGTERM stopped: it says the run was cancelled, and its
// "Your action" line agrees with what the request routing does with the saved state. The signal is a real one, handled
// by `installRunAbort`, at each point a run can have reached. `update-branch` has its own (`update-branch-signal.test.ts`).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  coordinatorIdentity,
  editedHead,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import { gitAt, implemented } from "./engine-fixtures.ts";
import { routeImplementRequest } from "./implement-routing.ts";
import { installRunAbort, type StopSignal } from "./run-abort.ts";
import type { PhaseRunner, RunTaskOptions } from "./run-task-types.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";

type Environment = Parameters<Parameters<typeof withEnvironment>[0]>[0];
interface Context {
  baseline?: boolean;
}
type Phase = (phase: string, context: Context, stop: () => never) => unknown;

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

const ACTION = {
  again: "Request it again if it is still wanted.",
  resume:
    "Request it again if it is still wanted; that resumes publication where it stopped.",
  comment:
    "Post a comment on the issue, then request it again if it is still wanted.",
  review: "Request Review on the pull request if the work is still wanted.",
  reviewAgain:
    "Request Review on the pull request again if it is still wanted.",
  newIssue:
    "A new request would be refused. Open a new issue if the work is still wanted.",
};

// The saved run record and the report it holds.
async function savedReport(stateDirectory: string) {
  const saved = readJson(
    await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
  );
  assert.ok(isRecord(saved) && isRecord(saved.report));
  const { body } = saved.report;
  assert.ok(typeof body === "string");
  return { saved, body };
}

// Runs the task with the real signal handlers; `stop` sends the signal and throws what the run then sees.
async function signalled(
  environment: Environment,
  signal: StopSignal,
  phase: Phase,
  options: Partial<RunTaskOptions> = {},
) {
  const { stateDirectory, source, metadata } = environment;
  const abort = installRunAbort({ deadlineMinutes: 5 });
  const stop = () => {
    process.emit(signal);
    throw abort.signal.reason;
  };
  const runner: PhaseRunner = {
    run: async (name: string, context: Context) => phase(name, context, stop),
  };
  try {
    await runTask(task, runner, stateDirectory, {
      coordinatorIdentity,
      signal: abort.signal,
      startFromMain: { repositoryPath: source },
      async initializeRunRepository({ record }) {
        await record(metadata);
        return metadata;
      },
      report: { local: true },
      diagnosticsRunId: randomUUID(),
      activity: {
        source: { repo: "owner/repo", issue: 42 },
        skipReason: "fixture",
        createTracker: () => ({}),
        canonicalDirectory: stateDirectory,
      },
      ...options,
    });
  } catch (error) {
    assert.equal(error, abort.signal.reason);
  } finally {
    abort.dispose();
  }
  return savedReport(stateDirectory);
}

const CANCELLED = "⏹ Cancelled before it finished";

function assertCancelled(
  body: string,
  signal: StopSignal,
  action: string,
  outcome = CANCELLED,
) {
  assert.ok(body.includes(`\n**Outcome:** ${outcome}\n`), body);
  assert.ok(body.includes(`\n**Your action:** ${action}\n`), body);
  assert.match(body, new RegExp(`received ${signal}`, "u"));
  assert.doesNotMatch(body, /technical failure|re-run once the cause/u);
}

const refusal = (saved: Record<string, unknown>) => {
  const decision = routeImplementRequest(saved);
  return decision.route === "refuse" ? decision.code : decision.route;
};

// A publication whose draft pull request is opened by `create`.
const publication = (create: () => unknown) => {
  let remote: string | null = null;
  // `retainCommit` is the property the fake shares with the publication's weak git type.
  const git: ReturnType<typeof gitAt> & {
    retainCommit?: undefined;
    publishBranch: (request: { commit: string }) => Promise<void>;
  } = {
    ...gitAt(() => remote),
    publishBranch: async ({ commit }) => {
      remote = commit;
    },
  };
  return {
    git,
    tracker: {
      findPullRequest: async () => null,
      createDraftPullRequest: async () => create(),
    },
  };
};
const opened = () => ({
  number: 7,
  url: "https://example.invalid/pull/7",
  draft: true,
});

for (const signal of SIGNALS) {
  test(`${signal} before any publication: request it again`, () =>
    withEnvironment(async (environment) => {
      const { saved, body } = await signalled(
        environment,
        signal,
        (_phase, _context, stop) => stop(),
      );
      assertCancelled(body, signal, ACTION.again);
      assert.equal(refusal(saved), "retry");
      assert.equal(saved.status, "failed");
      assert.equal(saved.stopCode, "fault");
      assert.equal(saved.error, `Received ${signal}`);
    }));

  test(`${signal} during the baseline check re-run: comment first, and the status stays checks-failed`, () =>
    withEnvironment(async (environment) => {
      const { saved, body } = await signalled(
        environment,
        signal,
        (phase, context, stop) => {
          if (phase === "implementation") return implemented(editedHead);
          if (context.baseline) return stop();
          return { result: "failed", findings: ["check-01: broken"] };
        },
      );
      assertCancelled(body, signal, ACTION.comment);
      assert.equal(refusal(saved), "no-new-input");
      assert.equal(saved.status, "checks-failed");
      assert.equal(saved.reasonKind, "unknown-failures");
    }));

  test(`a Review of a pull request cancelled by ${signal} says to request Review again`, () =>
    withEnvironment(async (environment) => {
      const { body } = await signalled(
        environment,
        signal,
        (phase, _context, stop) =>
          phase === "checks" ? { result: "passed" } : stop(),
        {
          startFromMain: undefined,
          activity: undefined,
          publication: publication(opened),
          reviewPullRequest: {
            number: 7,
            branch: "factory/other-task",
            head: editedHead,
            url: "https://example.invalid/pull/7",
            draft: true,
            title: "feat: do it",
            body: "Text",
            comparison: {},
          },
        },
      );
      assertCancelled(body, signal, ACTION.reviewAgain);
    }));
}

test("a baseline check re-run that fails for its own reason does not read as cancelled when a signal also arrives", () =>
  withEnvironment(async (environment) => {
    const { saved, body } = await signalled(
      environment,
      "SIGINT",
      (phase, context) => {
        if (phase === "implementation") return implemented(editedHead);
        if (context.baseline) {
          process.emit("SIGINT");
          throw new Error("disk full");
        }
        return { result: "failed", findings: ["check-01: broken"] };
      },
    );
    assert.match(
      body,
      /^\*\*Outcome:\*\* ❌ Failed: checks did not pass$/mu,
      body,
    );
    assert.equal(saved.stopSignal, undefined);
  }));

test("a check that a signal cut short reads as interrupted, not as an error", () =>
  withEnvironment(async (environment) => {
    const { body } = await signalled(
      environment,
      "SIGINT",
      (phase, _context, stop) =>
        phase === "implementation" ? implemented(editedHead) : stop(),
    );
    assert.match(
      body,
      /^\*\*Checks and review:\*\* Checks interrupted · Review: none$/mu,
      body,
    );
  }));

test("a signal that stops a correction from starting reads as cancelled", () =>
  withEnvironment(async (environment) => {
    const { saved, body } = await signalled(
      environment,
      "SIGTERM",
      (phase, context) => {
        if (phase === "implementation") return implemented(editedHead);
        if (!context.baseline)
          return { result: "failed", findings: ["check-01: broken"] };
        process.emit("SIGTERM");
        return { result: "passed" };
      },
    );
    assertCancelled(body, "SIGTERM", ACTION.comment);
    assert.equal(refusal(saved), "no-new-input");
    assert.equal(saved.status, "checks-failed");
  }));

test("a signal that stops a hook bypass correction keeps the bypass to judge, and says the run was cancelled", () =>
  withEnvironment(async (environment) => {
    const { saved, body } = await signalled(
      environment,
      "SIGINT",
      (phase) =>
        phase === "implementation"
          ? implemented(editedHead)
          : { result: "passed" },
      {
        hookGate: async () => {
          process.emit("SIGINT");
          return {
            detected: true,
            evidence: ["commit-msg was skipped"],
            hookChanges: [],
          };
        },
      },
    );
    assertCancelled(
      body,
      "SIGINT",
      `Judge the commits the run made. ${ACTION.newIssue}`,
      "⚠️ Needs you: a hook bypass was detected, and the run was cancelled before it finished",
    );
    assert.equal(refusal(saved), "not-retryable");
    assert.equal(saved.status, "needs-human");
    assert.equal(saved.reasonKind, "correction-exhausted");
    assert.match(body, /Hook bypass evidence:\n- commit-msg was skipped/u);
  }));

test("a signal after publication began, before review: requesting it again resumes publication", () =>
  withEnvironment(async (environment) => {
    const abortAt: { stop?: () => never } = {};
    const { saved, body } = await signalled(
      environment,
      "SIGINT",
      (phase, _context, stop) => {
        abortAt.stop = stop;
        return phase === "implementation"
          ? implemented(editedHead)
          : { result: "passed" };
      },
      { publication: publication(() => abortAt.stop?.()) },
    );
    assertCancelled(body, "SIGINT", ACTION.resume);
    assert.equal(refusal(saved), "recover-publication");
    assert.equal(saved.publicationNeedsAttention, true);
  }));

test("a signal after the draft pull request opens, before review: requesting it again resumes publication", () =>
  withEnvironment(async (environment) => {
    const { saved, body } = await signalled(
      environment,
      "SIGINT",
      (phase, _context, stop) => {
        if (phase === "implementation") return implemented(editedHead);
        return phase === "checks" ? { result: "passed" } : stop();
      },
      {
        publication: publication(() => {
          process.emit("SIGINT");
          return opened();
        }),
      },
    );
    assert.ok(isRecord(saved.publication));
    assert.ok(isRecord(saved.publication.pullRequest));
    assertCancelled(body, "SIGINT", ACTION.resume);
    assert.equal(refusal(saved), "recover-publication");
  }));

test("a signal during review with a draft pull request open: request Review, as a plain request is refused", () =>
  withEnvironment(async (environment) => {
    const { saved, body } = await signalled(
      environment,
      "SIGTERM",
      (phase, _context, stop) => {
        if (phase === "implementation") return implemented(editedHead);
        return phase === "checks" ? { result: "passed" } : stop();
      },
      { publication: publication(opened) },
    );
    assertCancelled(body, "SIGTERM", ACTION.review);
    assert.equal(refusal(saved), "publication-recovery");
    assert.equal(saved.status, "failed");
  }));

test("a signal during the final checks' baseline re-run still tells the pull request that they did not pass", () =>
  withEnvironment(async (environment) => {
    const writers = publication(opened);
    const notices: string[] = [];
    let headChecks = 0;
    const { saved, body } = await signalled(
      environment,
      "SIGTERM",
      (phase, context, stop) => {
        if (phase === "implementation") return implemented(editedHead);
        if (phase === "review")
          return {
            result: "reviewed",
            reviewedHead: editedHead,
            head: "c".repeat(40),
            summary: "Fixed a thing",
            findings: [],
            choices: [],
            criteria: [],
            prBody: "New body",
            prSummary: "```\na -> b\n```",
            prEvidence: "- **Before:** x\n- **After:** y",
            prMergeDanger: "**Door:** two-way\n\n**Blast Radius:** reports",
          };
        if (context.baseline) return stop();
        headChecks += 1;
        return headChecks === 1
          ? { result: "passed" }
          : { result: "failed", findings: ["check-01: broken"] };
      },
      {
        publication: {
          ...writers,
          tracker: {
            ...writers.tracker,
            postReviewComment: async (request: { body: string }) => {
              notices.push(request.body);
              return { id: 1 };
            },
          },
        },
      },
    );
    assert.equal(saved.failedStage, "final-checks");
    assertCancelled(body, "SIGTERM", ACTION.review);
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", /Final checks did not pass after review/u);
  }));

test("a cancelled third run says the task cannot be requested again", () =>
  withEnvironment(async (environment) => {
    const stopped: Phase = (_phase, _context, stop) => stop();
    await signalled(environment, "SIGINT", stopped);
    await signalled(environment, "SIGINT", stopped, { retryEnded: true });
    const { saved, body } = await signalled(environment, "SIGINT", stopped, {
      retryEnded: true,
    });
    assert.equal(saved.runNumber, 3);
    assertCancelled(body, "SIGINT", ACTION.newIssue);
    assert.equal(refusal(saved), "cap-reached");
  }));

test("a signal after an automatic retry succeeded does not say the retry stopped the run", () =>
  withEnvironment(async (environment) => {
    let attempts = 0;
    const { saved, body } = await signalled(
      environment,
      "SIGINT",
      (phase, _context, stop) => {
        if (phase !== "implementation") return stop();
        attempts += 1;
        if (attempts === 1)
          throw Object.assign(new Error("fetch failed"), {
            code: "ECONNRESET",
          });
        return implemented(editedHead);
      },
      {
        inspectTaskWorkspace: async () => ({
          head: environment.startingCommit,
          dirty: false,
        }),
      },
    );
    assert.equal(attempts, 2, "the fault was retried");
    assert.equal(saved.status, "failed");
    assert.match(body, /A transient fault \(network\) .* retried/u);
    assert.doesNotMatch(body, /The retry did not help/u);
  }));

test("a run that fails for another reason after a signal still reads as a technical failure", () =>
  withEnvironment(async (environment) => {
    await assert.rejects(
      signalled(environment, "SIGINT", () => {
        process.emit("SIGINT");
        throw new Error("disk full");
      }),
    );
    const { body } = await savedReport(environment.stateDirectory);
    assert.match(body, /\*\*Outcome:\*\* ❌ Failed: a technical failure/u);
  }));
