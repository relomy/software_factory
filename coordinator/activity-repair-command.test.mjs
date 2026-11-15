// The `repair-activity` command and its production tracker: argument handling, exit codes, output and the writer
// credential and identity rules, with a fake gh runner and temporary directories. No GitHub, model or real home.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  createRepairTracker,
  runRepairActivityCommand,
} from "./activity-repair.mjs";
import { main } from "./cli.mjs";
import { fakeTracker } from "./activity-fixtures.mjs";
import {
  LABEL,
  endedRun,
  stuckTracker,
  withCanonical,
} from "./activity-repair-fixtures.mjs";

async function capture(work) {
  const lines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await work();
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

const command = (canonical, args, dependencies = {}) =>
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
    const summary = JSON.parse(ok.out.join("\n"));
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
    assert.equal(JSON.parse(failed.out.join("\n")).status, "failed");

    for (const bad of [
      [],
      ["--task-id"],
      ["--task-id", "a", "--task-id", "b"],
      ["--task-id", "a", "--bogus"],
    ]) {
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
  (calls, { login = "operator" } = {}) =>
  async (args, options = {}) => {
    calls.push({ args, env: options.env });
    if (args[0] === "api" && args[1] === "user") return `${login}\n`;
    if (args[1]?.includes("/labels?per_page"))
      return JSON.stringify([[{ name: LABEL }]]);
    return "";
  };

const SAVED = { mode: "gh-fallback", login: "operator" };

test("the production tracker uses the writer token host-side only and the saved identity must match", async () => {
  const calls = [];
  const token = "ghp_VERY_SECRET";
  const tracker = await createRepairTracker({
    source: { repo: "o/r", issue: 7 },
    writerIdentity: { mode: "explicit-credential", login: "bot" },
    env: { FACTORY_WRITER_TOKEN: token },
    gh: gh(calls, { login: "bot" }),
  });
  assert.deepEqual(await tracker.readIssueLabels({ repo: "o/r", issue: 7 }), [
    LABEL,
  ]);
  await tracker.removeIssueLabel({ repo: "o/r", issue: 7, label: LABEL });
  for (const call of calls) {
    assert.equal(JSON.stringify(call.args).includes(token), false);
    assert.equal(call.env?.GH_TOKEN, token);
  }
  assert.deepEqual(calls.at(-1).args.slice(0, 3), [
    "api",
    "--method",
    "DELETE",
  ]);
  assert.match(
    calls.at(-1).args[3],
    /repos\/o\/r\/issues\/7\/labels\/agent%3Ain-progress/
  );
});

for (const [name, saved, env, login, pattern] of [
  [
    "a different credential mode",
    SAVED,
    { FACTORY_WRITER_TOKEN: "t" },
    "operator",
    /credential mode/,
  ],
  ["a different login", SAVED, {}, "someone-else", /login/],
  ["an unresolvable login when one was saved", SAVED, {}, "", /login/],
]) {
  test(`the production tracker refuses ${name} before any label call`, async () => {
    const calls = [];
    await assert.rejects(
      createRepairTracker({
        source: { repo: "o/r", issue: 7 },
        writerIdentity: saved,
        env,
        gh: gh(calls, { login }),
      }),
      pattern
    );
    assert.equal(
      calls.some((call) => call.args.some((a) => String(a).includes("labels"))),
      false
    );
  });
}

test("a record with no saved identity is repaired with the current writer identity", async () => {
  const tracker = await createRepairTracker({
    source: { repo: "o/r", issue: 7 },
    writerIdentity: null,
    env: {},
    gh: gh([]),
  });
  assert.equal(typeof tracker.removeIssueLabel, "function");
});
