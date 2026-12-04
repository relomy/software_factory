// The `repair-activity` command and its production tracker: argument handling, exit codes, output and the writer
// credential and identity rules, with a fake gh runner and temporary directories. No GitHub, model or real home.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  repairActivity,
  runRepairActivityCommand,
} from "./activity-repair.mjs";
import { createActivityTracker } from "./gh.mjs";
import { main } from "./cli.ts";
import { LABEL } from "./activity-repair-fixtures.mjs";
import {
  endedRun,
  fakeTracker,
  stuckTracker,
  withCanonical,
} from "./activity-repair-typed-fixtures.ts";

/** What a command printed and the exit code it returned. */
interface Captured {
  out: string[];
  err: string[];
  code?: number;
}

/** The JSON summary `repair-activity` prints, as far as the tests read it. */
interface RepairSummary {
  status: string;
  taskId: string;
  source: unknown;
  note: string;
}

/** The writer identities of a saved record and of its repair diagnostics. */
interface SavedIdentities {
  writerIdentity?: unknown;
  activity: { sync: { writerIdentity?: unknown } };
  events: { type?: string; writerIdentity?: unknown }[];
}

/** A `gh` call the fake runner saw. */
interface GhCall {
  args: string[];
  env: Record<string, string> | undefined;
}

/** What `repairActivity`, and so the command, takes besides the arguments. */
type RepairDependencies = Parameters<typeof repairActivity>[0];
type ParseSummary = (text: string) => RepairSummary;
type ParseSaved = (text: string) => SavedIdentities;
// A writer identity case: its name, the environment, the login `gh` reports and the identity recorded.
type IdentityCase = [
  name: string,
  env: Record<string, string>,
  login: string,
  expected: { mode: string; login: string | null },
];

async function capture(work: () => Promise<number>) {
  const lines: Captured = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts: unknown[]) => lines.out.push(parts.join(" "));
  console.error = (...parts: unknown[]) => lines.err.push(parts.join(" "));
  try {
    lines.code = await work();
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

const command = (
  canonical: string,
  args: string[],
  dependencies: Partial<RepairDependencies> = {}
) =>
  capture(() =>
    runRepairActivityCommand(args, {
      canonicalDirectory: canonical,
      ...dependencies,
    })
  );

test("a confirmed repair prints a bounded summary and exits 0; refusal and failure exit 1; bad arguments exit 2", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const tracker = fakeTracker({ labels: [LABEL] });
    const createTracker = () => tracker;
    const ok = await command(
      canonical,
      ["--task-id", "task-a", "--state-dir", canonical],
      { createTracker }
    );
    assert.equal(ok.code, 0, ok.err.join("\n"));
    const summary = (JSON.parse as ParseSummary)(ok.out.join("\n"));
    assert.equal(summary.status, "confirmed");
    assert.equal(summary.taskId, "task-a");
    assert.deepEqual(summary.source, { repo: "o/r", issue: 7 });
    assert.match(summary.note, /absence is not proof/i);

    const refused = await command(canonical, ["--task-id", "nope"], {
      createTracker,
    });
    assert.equal(refused.code, 1);
    assert.match(
      refused.err.join("\n"),
      /Repair refused: No saved state record/
    );

    await endedRun(canonical, { id: "task-c", tracker: stuckTracker([LABEL]) });
    const failing = fakeTracker({
      labels: [LABEL],
      hooks: {
        read: async () => {
          throw new Error("rate limited");
        },
      },
    });
    const failed = await command(canonical, ["--task-id", "task-c"], {
      createTracker: () => failing,
    });
    assert.equal(failed.code, 1);
    assert.equal(
      (JSON.parse as ParseSummary)(failed.out.join("\n")).status,
      "failed"
    );

    for (const bad of [
      [],
      ["--task-id"],
      ["--task-id", "a", "--task-id", "b"],
      ["--task-id", "a", "--bogus"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const usage = await command(canonical, bad, { createTracker });
      assert.equal(usage.code, 2);
      assert.match(usage.err.join("\n"), /Usage: .*repair-activity/);
    }
  }));

test("the CLI routes `repair-activity` to the command without a model, runner or writers", async () => {
  const usage = await capture(() => main(["repair-activity"]));
  assert.equal(usage.code, 2);
  assert.match(usage.err.join("\n"), /Usage: .*repair-activity/);
});

const gh =
  (calls: GhCall[], { login = "operator" }: { login?: string } = {}) =>
  async (args: string[], options: { env?: Record<string, string> } = {}) => {
    calls.push({ args, env: options.env });
    if (args[0] === "api" && args[1] === "user") return `${login}\n`;
    if (args[1]?.includes("/labels?per_page"))
      return JSON.stringify([[{ name: LABEL }]]);
    return "";
  };

const SAVED = { mode: "gh-fallback", login: "operator" };

test("the shared production tracker uses the writer token host-side only and reports the repair-time identity", async () => {
  const calls: GhCall[] = [];
  const token = "ghp_VERY_SECRET";
  const { tracker, identity } = await createActivityTracker({
    repo: "o/r",
    env: { FACTORY_WRITER_TOKEN: token },
    gh: gh(calls, { login: "bot" }),
  });
  assert.deepEqual(identity, { mode: "explicit-credential", login: "bot" });
  assert.deepEqual(await tracker.readIssueLabels({ repo: "o/r", issue: 7 }), [
    LABEL,
  ]);
  await tracker.removeIssueLabel({ repo: "o/r", issue: 7, label: LABEL });
  for (const call of calls) {
    assert.equal(JSON.stringify(call.args).includes(token), false);
    assert.equal(call.env?.GH_TOKEN, token);
  }
  assert.deepEqual(calls.at(-1)!.args.slice(0, 3), [
    "api",
    "--method",
    "DELETE",
  ]);
  assert.match(
    calls.at(-1)!.args[3]!,
    /repos\/o\/r\/issues\/7\/labels\/agent%3Ain-progress/
  );
});

for (const [name, env, login, expected] of [
  [
    "a different credential mode",
    { FACTORY_WRITER_TOKEN: "t" },
    "operator",
    { mode: "explicit-credential", login: "operator" },
  ],
  [
    "a different login",
    {},
    "someone-else",
    { mode: "gh-fallback", login: "someone-else" },
  ],
  ["an unresolvable login", {}, "", { mode: "gh-fallback", login: null }],
] satisfies IdentityCase[]) {
  test(`the shared production tracker no longer requires the saved writer identity: ${name} is recorded, not refused`, async () => {
    const calls: GhCall[] = [];
    const { tracker, identity } = await createActivityTracker({
      repo: "o/r",
      env,
      gh: gh(calls, { login }),
    });
    assert.deepEqual(identity, expected);
    assert.notDeepEqual(identity, SAVED);
    assert.equal(typeof tracker.removeIssueLabel, "function");
  });
}

test("repair under a different writer identity succeeds and records the repair-time identity in its diagnostics, leaving the saved identity", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    const before = (JSON.parse as ParseSaved)(
      await readFile(join(canonical, "task-a.json"), "utf8")
    );
    const repairIdentity = { mode: "explicit-credential", login: "bot" };
    const tracker = fakeTracker({ labels: [LABEL] });
    const outcome = await repairActivity({
      stateDirectory: canonical,
      canonicalDirectory: canonical,
      taskId: "task-a",
      createTracker: async (request) => {
        // The saved identity is no longer offered as a rule for the tracker to enforce.
        assert.equal("writerIdentity" in request, false);
        return { tracker, identity: repairIdentity };
      },
    });
    assert.equal(outcome.status, "confirmed");
    const after = (JSON.parse as ParseSaved)(
      await readFile(join(canonical, "task-a.json"), "utf8")
    );
    assert.deepEqual(after.writerIdentity, before.writerIdentity);
    assert.deepEqual(after.activity.sync.writerIdentity, repairIdentity);
    const event = after.events.at(-1)!;
    assert.equal(event.type, "activity-repair");
    assert.deepEqual(event.writerIdentity, repairIdentity);
  }));

test("a repair with a plain tracker records no identity", () =>
  withCanonical(async ({ canonical }) => {
    await endedRun(canonical, { tracker: stuckTracker([LABEL]) });
    await repairActivity({
      stateDirectory: canonical,
      canonicalDirectory: canonical,
      taskId: "task-a",
      createTracker: () => fakeTracker({ labels: [LABEL] }),
    });
    const after = (JSON.parse as ParseSaved)(
      await readFile(join(canonical, "task-a.json"), "utf8")
    );
    assert.equal(after.activity.sync.writerIdentity, undefined);
  }));

test("a record with no saved identity is repaired with the current writer identity", async () => {
  const { tracker } = await createActivityTracker({
    repo: "o/r",
    env: {},
    gh: gh([]),
  });
  assert.equal(typeof tracker.removeIssueLabel, "function");
});
