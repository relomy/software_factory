// The run summary of an `update-branch` run, through the real command (`runUpdateBranchCommand`) over real git: one
// `run-summary-<runId>.json` in the run's diagnostics folder, in the schema Review, Implement and Explore write, for each
// way the run ends. Faked: GitHub's writers and the phase runner that runs the target's checks.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { runUpdateBranchCommand } from "./update-branch-command.ts";
import { scenario, seedWith } from "./update-branch-fixture.ts";

type Context = ReturnType<typeof scenario>;
interface SavedSummary {
  runId: string;
  schemaVersion: number;
  operation: string;
  target: unknown;
  coordinatorCommit: unknown;
  outcome: Record<string, unknown> | null;
  phases: {
    kind: string;
    attempt: number;
    startedAt: string;
    endedAt: string;
    incomplete: boolean;
    sessions: unknown[];
    usage: unknown;
    modelCommands: unknown[];
  }[];
}
type Checks = (signal?: AbortSignal) => Promise<unknown>;

const SECRET = "ghp_0123456789abcdefghijklmnopqrstuvwxyz";

function dependencies(
  context: Context,
  checks: Checks,
  readFails = false,
  events: string[] = [],
) {
  const { tracker } = context.dependencies();
  if (readFails)
    tracker.getPullRequest = () => Promise.reject(new Error(`read ${SECRET}`));
  const labels = new Set<string>();
  const identity = { mode: "gh-fallback" as const, login: "operator" };
  const labelTracker = {
    ...tracker,
    lockConversation: () => Promise.resolve("locked" as const),
    readIssueLabels: () => Promise.resolve([...labels]),
    addIssueLabel: ({ label }: { label: string }) => {
      labels.add(label);
      return Promise.resolve({});
    },
    removeIssueLabel: ({ label }: { label: string }) => {
      labels.delete(label);
      return Promise.resolve({});
    },
  };
  return {
    session: { mode: "gh-fallback", secrets: () => [] } as never,
    createWriters: () => Promise.resolve({ tracker: labelTracker, identity }),
    createActivityTracker: () => ({ tracker: labelTracker, identity }),
    writeRunRecord: () => Promise.resolve(),
    createPhaseRunner: (() =>
      Promise.resolve({
        run: (_phase: string, { signal }: { signal?: AbortSignal }) =>
          checks(signal),
        close: () => Promise.resolve(void events.push("close")),
        sweepLeftovers: () => Promise.resolve(void events.push("sweep")),
      })) as never,
  };
}

// `defaultStateDirectory` is under HOME, so each test has a home of its own and the summary is read from it.
async function withCommand(
  setup: (context: Context) => void,
  body: (run: {
    context: Context;
    state: string;
    start: (
      checks?: Checks,
      extra?: string[],
      readFails?: boolean,
      events?: string[],
    ) => { done: Promise<number>; args: string[] };
    summaries: () => { folder: string; file: string; text: string }[];
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "update-branch-summary-"));
  const home = process.env.HOME;
  process.env.HOME = join(root, "home");
  const state = join(
    root,
    "home",
    ".local",
    "share",
    "software-factory",
    "coordinator",
  );
  mkdirSync(state, { recursive: true });
  try {
    const context = scenario(root);
    setup(context);
    context.clone();
    await body({
      context,
      state,
      start(
        checks = () => Promise.resolve({ result: "passed" }),
        extra = [],
        readFails = false,
        events: string[] = [],
      ) {
        const args = ["--pr", "7", "--repo", context.checkout, ...extra];
        return {
          args,
          done: runUpdateBranchCommand(
            args,
            dependencies(context, checks, readFails, events),
          ),
        };
      },
      summaries() {
        const diagnostics = join(state, "diagnostics");
        const folders = readdirSync(diagnostics).filter((name) =>
          name.startsWith("update-branch-7-"),
        );
        return folders.flatMap((folder) =>
          readdirSync(join(diagnostics, folder))
            .filter((file) => /^run-summary-.+\.json$/u.test(file))
            .map((file) => ({
              folder,
              file,
              text: readFileSync(join(diagnostics, folder, file), "utf8"),
            })),
        );
      },
    });
  } finally {
    process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  }
}

const behind = (context: Context) => {
  context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
  context.onBase({
    "b.txt": "base\n",
    ".factory.json": JSON.stringify({ checks: ["true"] }),
  });
};

/** The one summary of the run, with the facts every outcome shares checked. */
function onlySummary(
  summaries: { folder: string; file: string; text: string }[],
  { before, after }: { before: number; after: number },
) {
  assert.equal(summaries.length, 1, "exactly one summary");
  const { folder, file, text } = summaries[0]!;
  const summary = JSON.parse(text) as SavedSummary;
  assert.match(folder, /^update-branch-7-[0-9a-f]{8}$/u);
  assert.equal(file, `run-summary-${summary.runId}.json`);
  assert.equal(summary.schemaVersion, 1);
  assert.equal(summary.operation, "update-branch");
  assert.deepEqual(summary.target, { repo: "owner/repo", number: 7 });
  assert.equal(typeof summary.coordinatorCommit, "string");
  assert.equal(summary.phases.length, 1);
  const phase = summary.phases[0]!;
  assert.equal(phase.kind, "merge");
  assert.equal(phase.attempt, 1);
  const started = Date.parse(phase.startedAt);
  const ended = Date.parse(phase.endedAt);
  assert.ok(started >= before && started <= ended, "start is the real start");
  assert.ok(ended <= after, "end is the real end");
  assert.equal(phase.incomplete, false);
  // The conflict phase's model and tokens are not exposed to the run, so none are claimed.
  assert.deepEqual(phase.sessions, []);
  assert.equal(phase.usage, null);
  assert.deepEqual(phase.modelCommands, []);
  assert.deepEqual(Object.keys(summary.outcome!), ["status"]);
  return { summary, text };
}

test("the checks runner is swept once, after its close, when the run ends", () =>
  withCommand(behind, async ({ start }) => {
    const events: string[] = [];
    assert.equal(
      await start(
        () => Promise.resolve({ result: "passed" }),
        [],
        false,
        events,
      ).done,
      0,
    );
    assert.deepEqual(events, ["close", "sweep"]);
  }));

test("an up-to-date run saves a summary with outcome up-to-date", () =>
  withCommand(
    (context) => context.onPullRequest({ "c.txt": "c\n" }),
    async ({ start, summaries }) => {
      const before = Date.now();
      assert.equal(await start().done, 0);
      const { summary } = onlySummary(summaries(), {
        before,
        after: Date.now(),
      });
      assert.deepEqual(summary.outcome, { status: "up-to-date" });
    },
  ));

test("an updated run saves a summary with outcome updated, readable by the same readers as Review's", () =>
  withCommand(behind, async ({ start, summaries, state }) => {
    const before = Date.now();
    assert.equal(await start().done, 0);
    const { summary } = onlySummary(summaries(), {
      before,
      after: Date.now(),
    });
    assert.deepEqual(summary.outcome, { status: "updated" });
    // As the other operations' summaries: a private file in a private folder of the diagnostics tree.
    const folder = join(state, "diagnostics", summaries()[0]!.folder);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(
      statSync(join(folder, summaries()[0]!.file)).mode & 0o777,
      0o600,
    );
  }));

test("a run that ends needs-human (a conflict with no model phase) saves a summary with outcome needs-human", () =>
  withCommand(
    (context) => {
      context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
      context.onBase({ "a.txt": seedWith(3, "base line") });
    },
    async ({ start, summaries }) => {
      const before = Date.now();
      assert.equal(await start().done, 3);
      const { summary } = onlySummary(summaries(), {
        before,
        after: Date.now(),
      });
      assert.deepEqual(summary.outcome, { status: "needs-human" });
    },
  ));

test("a run whose checks fail saves a summary with outcome checks-failed, and no check output", () =>
  withCommand(behind, async ({ start, summaries }) => {
    const before = Date.now();
    const checks = () =>
      Promise.resolve({ result: "failed", findings: [`TOKEN=${SECRET}`] });
    assert.equal(await start(checks).done, 2);
    const { summary, text } = onlySummary(summaries(), {
      before,
      after: Date.now(),
    });
    assert.deepEqual(summary.outcome, { status: "checks-failed" });
    assert.ok(!text.includes(SECRET), "no text of the run enters the summary");
  }));

test("a run whose push is rejected saves a summary with outcome push-rejected", () =>
  withCommand(behind, async ({ context, start, summaries }) => {
    const before = Date.now();
    // The branch moves while the checks run, so the push's lease refuses it.
    const checks = () => {
      context.onPullRequest({ "d.txt": "d\n" }, "moved during the run");
      return Promise.resolve({ result: "passed" });
    };
    assert.equal(await start(checks).done, 3);
    const { summary } = onlySummary(summaries(), {
      before,
      after: Date.now(),
    });
    assert.deepEqual(summary.outcome, { status: "push-rejected" });
  }));

test("a run stopped by the deadline saves a summary with outcome needs-human, ended at the stop", () =>
  withCommand(behind, async ({ start, summaries }) => {
    const before = Date.now();
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let started!: () => void;
      const checking = new Promise<void>((resolve) => (started = resolve));
      const { done } = start(
        (signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason));
            started();
          }),
        ["--deadline-minutes", "1"],
      );
      await checking;
      mock.timers.tick(60_000);
      assert.equal(await done, 3);
    } finally {
      mock.timers.reset();
    }
    const { summary } = onlySummary(summaries(), {
      before,
      after: Date.now(),
    });
    assert.deepEqual(summary.outcome, { status: "needs-human" });
  }));

test("a run that fails before its end saves a summary with no phases and a null outcome, and none of the error's text", () =>
  withCommand(
    (context) => context.onPullRequest({ "c.txt": "c\n" }),
    async ({ start, summaries }) => {
      await assert.rejects(start(undefined, [], true).done, /read/u);
      const [only] = summaries();
      const summary = JSON.parse(only!.text) as SavedSummary;
      assert.equal(summary.operation, "update-branch");
      assert.deepEqual(summary.target, { repo: "owner/repo", number: 7 });
      assert.equal(summary.outcome, null);
      assert.deepEqual(summary.phases, []);
      assert.ok(!only!.text.includes(SECRET));
    },
  ));

test("a refused request is no run and saves no summary, as for a Review", () =>
  withCommand(
    (context) => {
      context.onPullRequest({ "c.txt": "c\n" });
      context.facts.state = "closed";
    },
    async ({ start, state }) => {
      const errors = mock.method(console, "error", () => undefined);
      try {
        assert.equal(await start().done, 4);
      } finally {
        errors.mock.restore();
      }
      assert.equal(
        readdirSync(state).some((name) => name === "diagnostics"),
        false,
      );
    },
  ));

test("a summary that cannot be written is a warning and changes neither the outcome nor the exit code", () =>
  withCommand(
    (context) => context.onPullRequest({ "c.txt": "c\n" }),
    async ({ start, state }) => {
      // A file where the diagnostics folder belongs: no summary can be written.
      writeFileSync(join(state, "diagnostics"), "");
      const errors = mock.method(console, "error", () => undefined);
      try {
        assert.equal(await start().done, 0);
        assert.ok(
          errors.mock.calls.some((call) =>
            /Could not record process diagnostics/u.test(
              String(call.arguments[0]),
            ),
          ),
          "the failure is reported",
        );
      } finally {
        errors.mock.restore();
      }
    },
  ));
