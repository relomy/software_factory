// The queue wait and the run time a record carries (#1072), read from runs driven through `main`: the record the job
// output gets, and the one in the report.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "../scripts/test-support/child-env.ts";
import { readJson } from "../scripts/test-support/json-reader.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { quiet, runners, withSource } from "./cli-independent-task-fixtures.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import { report as exploreReport } from "./fixtures/explore.ts";
import { runCli, withReviewRequest } from "./review-request-fixture.ts";
import { parseRunComment } from "./run-comment.ts";
import { runRecordOutputJson, type RunRecord } from "./run-record.ts";
import { readRequestedAt } from "./run-timing.ts";
import { fields, text } from "./shape-parsers.ts";

const START = Date.parse("2026-12-20T10:00:00Z");
const EVENT_ID = "41";
const env = { LABEL_EVENT_ID: EVENT_ID };

// GitHub's answer to "Get an issue event", 45 minutes before the start, cut to the fields a reader may use.
const labeled = (
  operation: string,
  number: number,
  over: Record<string, unknown> = {},
) => ({
  id: 41,
  event: "labeled",
  created_at: "2026-12-20T09:15:00Z",
  label: { name: `agent:${operation}` },
  issue: { number },
  ...over,
});

// A `gh` that answers the event read and nothing else, and keeps the endpoints it was asked for.
function eventGh(answer: unknown) {
  const calls: string[] = [];
  return {
    calls,
    gh: async (args: string[]) => {
      calls.push(args.join(" "));
      if (answer instanceof Error) throw answer;
      return typeof answer === "string" ? answer : JSON.stringify(answer);
    },
  };
}

const clock = (t: TestContext) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  return (seconds: number) => t.mock.timers.tick(seconds * 1000);
};

const times = ({ queuedSeconds, runSeconds }: RunRecord) => ({
  queuedSeconds,
  runSeconds,
});

// Runs an Explore of issue 9 whose exploration takes 90 seconds and whose posting takes 60, and gives both its records.
async function explore(
  t: TestContext,
  answer: unknown,
  requestEnv: Record<string, string> = env,
) {
  const f = await exploreFixture(t);
  const pass = clock(t);
  const { calls, gh } = eventGh(answer);
  const written: RunRecord[] = [];
  const { github } = f;
  const { createComment } = github;
  github.createComment = async (...comment) => {
    pass(60);
    return createComment(...comment);
  };
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      pass(90);
      return structuredClone(exploreReport);
    },
  });
  const exitCode = await quiet(f.args, {
    ...f.dependencies,
    gh,
    env: requestEnv,
    writeRunRecord: async (record: RunRecord) => {
      written.push(record);
    },
  });
  assert.equal(exitCode, 0);
  const comment = f.published.at(-1);
  assert.ok(comment);
  const [output] = written;
  assert.ok(output && written.length === 1);
  assert.deepEqual(parseRunComment(comment).record, output);
  return { calls, comment, times: times(output) };
}

test("an Explore record carries the wait since its label and the time to its end, not to its posting", async (t) => {
  const run = await explore(t, labeled("explore", 9));
  assert.deepEqual(run.times, { queuedSeconds: 2700, runSeconds: 90 });
  assert.deepEqual(run.calls, ["api repos/owner/project/issues/events/41"]);
  assert.match(run.comment, /\nQueue wait: 45m 0s · Run time: 1m 30s\n/u);
});

test("a request with no label event has no wait and reads nothing", async (t) => {
  const run = await explore(t, labeled("explore", 9), {});
  assert.deepEqual(run.times, { queuedSeconds: null, runSeconds: 90 });
  assert.deepEqual(run.calls, []);
  assert.match(run.comment, /\nQueue wait: not recorded · Run time: 1m 30s\n/u);
});

for (const [name, answer] of [
  ["a failed read", new Error("HTTP 404")],
  ["an answer that is not JSON", "<html>"],
  [
    "an event with no readable time",
    labeled("explore", 9, { created_at: "soon" }),
  ],
] satisfies [string, unknown][])
  test(`${name} of the label event leaves no wait and the run goes on`, async (t) => {
    const run = await explore(t, answer);
    assert.deepEqual(run.times, { queuedSeconds: null, runSeconds: 90 });
  });

for (const [name, answer] of [
  ["another number", labeled("explore", 10)],
  ["another label", labeled("implement", 9)],
  ["a removed label", labeled("explore", 9, { event: "unlabeled" })],
] satisfies [string, unknown][])
  test(`an event for ${name} is not this run's wait`, async (t) => {
    const run = await explore(t, answer);
    assert.deepEqual(run.times, { queuedSeconds: null, runSeconds: 90 });
  });

test("an Explore run ended by a failure has its time to that failure", async (t) => {
  const f = await exploreFixture(t);
  const pass = clock(t);
  const written: RunRecord[] = [];
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      pass(30);
      throw new Error("model failed");
    },
  });
  await quiet(f.args, {
    ...f.dependencies,
    gh: eventGh(labeled("explore", 9)).gh,
    env,
    writeRunRecord: async (record: RunRecord) => {
      written.push(record);
    },
  });
  assert.deepEqual(written.map(times), [
    { queuedSeconds: 2700, runSeconds: 30 },
  ]);
});

test("an Explore run whose posting fails keeps the end its report was rendered with", async (t) => {
  const f = await exploreFixture(t);
  const pass = clock(t);
  const written: RunRecord[] = [];
  const posted: string[] = [];
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      pass(90);
      return structuredClone(exploreReport);
    },
  });
  f.github.createComment = async (_issue, body) => {
    posted.push(body);
    pass(60);
    throw new Error("posting failed");
  };
  await quiet(f.args, {
    ...f.dependencies,
    env: {},
    writeRunRecord: async (record: RunRecord) => {
      written.push(record);
    },
  });
  const [body] = posted;
  assert.ok(body);
  assert.equal(parseRunComment(body).record?.runSeconds, 90);
  assert.deepEqual(written.map(times), [
    { queuedSeconds: null, runSeconds: 90 },
  ]);
});

test("an Implement record carries both, the same in its report and its job output", async (t) => {
  const pass = clock(t);
  await withSource(async ({ source, stateDir }) => {
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    const written: RunRecord[] = [];
    const { calls, gh } = eventGh(labeled("implement", 7));
    await quiet(
      [
        "run",
        "--repo",
        source,
        "--issue",
        "7",
        "--state-dir",
        stateDir,
        "--no-writers",
      ],
      {
        ...runners({
          implementation: () => {
            pass(120);
            return { result: "question", questions: ["Proceed?"] };
          },
        }),
        fetchIssue: async () => ({ title: "T", body: "B", comments: [] }),
        gh,
        env,
        writeRunRecord: async (record: RunRecord) => {
          pass(60);
          written.push(record);
        },
      },
    );
    assert.deepEqual(calls, ["api repos/o/r/issues/events/41"]);
    assert.deepEqual(written.map(times), [
      { queuedSeconds: 2700, runSeconds: 120 },
    ]);
    const saved = fields(
      readJson(
        await readFile(join(stateDir, "github-o-r-issue-7-dry.json"), "utf8"),
      ),
      "the saved run",
    );
    const body = text(fields(saved.report, "report").body, "report.body");
    assert.deepEqual(parseRunComment(body).record, written[0]);
  });
});

for (const [name, event, queuedSeconds] of [
  ["a labelled Review", labeled("review", 7), 2700],
  // The receiver starts it in the Implement job, whose LABEL_EVENT_ID names the implement label on the issue.
  [
    "an automatic Review after an Implement run",
    labeled("implement", 12),
    null,
  ],
] satisfies [string, unknown, number | null][])
  test(`${name} has a wait of ${queuedSeconds}`, (t) => {
    clock(t);
    return withReviewRequest({}, async ({ deps, args }) => {
      const written: RunRecord[] = [];
      const { calls, gh } = eventGh(event);
      const out = await runCli(args(), {
        ...deps,
        gh,
        env,
        writeRunRecord: async (record) => {
          written.push(record);
        },
      });
      assert.equal(out.thrown, undefined);
      assert.deepEqual(calls, ["api repos/o/r/issues/events/41"]);
      assert.deepEqual(written.map(times), [{ queuedSeconds, runSeconds: 0 }]);
    });
  });

test("a request the event cannot belong to reads nothing", async () => {
  const { calls, gh } = eventGh(labeled("implement", 7));
  const request = {
    operation: "implement",
    repository: "o/r",
    number: 7,
    taskId: null,
  } as const;
  assert.equal(
    await readRequestedAt(EVENT_ID, request, gh),
    "2026-12-20T09:15:00Z",
  );
  calls.length = 0;
  const none = await Promise.all([
    readRequestedAt("41/../../..", request, gh),
    readRequestedAt("", request, gh),
    readRequestedAt(EVENT_ID, { ...request, repository: null }, gh),
    readRequestedAt(EVENT_ID, { ...request, number: null }, gh),
    readRequestedAt(EVENT_ID, { ...request, operation: "update-branch" }, gh),
    readRequestedAt(EVENT_ID, { ...request, operation: null }, gh),
  ]);
  assert.deepEqual(
    none,
    none.map(() => null),
  );
  assert.deepEqual(calls, []);
});

// The process entry point's own record, of a run that ends before the engine saves one: its issue cannot be read.
test("the CLI's fallback record carries the wait and the run time", async (t) => {
  const f = await exploreFixture(t);
  const repository = f.args[f.args.indexOf("--repo") + 1];
  assert.ok(repository);
  const bin = join(repository, "bin");
  await mkdir(bin);
  const event = labeled("implement", 9, {
    created_at: new Date(Date.now() - 3_600_000).toISOString(),
  });
  await writeFile(
    join(bin, "gh"),
    `#!/bin/sh\ncase "$*" in *issues/events/41*) echo '${JSON.stringify(event)}';; *) exit 1;; esac\n`,
    { mode: 0o755 },
  );
  const output = join(bin, "output");
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("./cli.ts", import.meta.url)),
      "run",
      "--repo",
      repository,
      "--issue",
      "9",
      "--state-dir",
      join(repository, "state"),
    ],
    {
      encoding: "utf8",
      env: childEnv({
        ...process.env,
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_ACTIONS: "true",
        FACTORY_ACTIONS_SUMMARY: "1",
        GITHUB_OUTPUT: output,
      }),
    },
  );
  assert.equal(result.status, 1, result.stderr);
  const record = fields(
    readJson(runRecordOutputJson(await readFile(output, "utf8"))),
    "the record",
  );
  assert.equal(record.status, null, "the engine saved nothing");
  assert.ok(typeof record.queuedSeconds === "number");
  assert.ok(record.queuedSeconds >= 3600 && record.queuedSeconds < 3700);
  assert.ok(typeof record.runSeconds === "number");
  assert.ok(record.runSeconds >= 0 && record.runSeconds < 100);
});
