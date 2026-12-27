import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildReport,
  parseArguments,
  renderHtml,
  renderReport,
  runCommandReport,
} from "./command-report.ts";

// Every record here is made up; none is copied from a run. The shapes are those of the writers that
// ./command-report/run-timeline.ts cites, which are private to the runner and so cannot be imported here.
const DAY = "2026-12-22";
const SECRET_TEXT = "made-up-private-wording";

const at = (second: number, day = DAY) =>
  new Date(Date.parse(`${day}T10:00:00.000Z`) + second * 1000).toISOString();
const lines = (records: unknown[]) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

interface Tool {
  /** Seconds from the run's start. */
  from: number;
  to?: number;
  command?: string;
  tool?: string;
}

interface Turn {
  /** The file name after the task, such as `review-1-correction-fix`. */
  name: string;
  from: number;
  to: number;
  tools?: Tool[];
  /** No `result` line, as when the turn was killed. */
  unfinished?: boolean;
  /** Left out of the folder, though the transcript has its requests. */
  missing?: boolean;
}

interface Run {
  operation?: "implement" | "review";
  day?: string;
  seconds?: number;
  turns?: Turn[];
  /** A checks-scope setup, then one check that ends at `to`. */
  checks?: { setup: [number, number]; to: number }[];
  unended?: boolean;
}

let sequence = 0;
const TASK = "github-acme-app-issue-0";

/** The stream lines of one turn, and the same requests as transcript lines. */
function turnRecords(turn: Turn, day: string) {
  sequence += 1;
  const message = `msg_${sequence}`;
  const events: unknown[] = [];
  const tools = turn.tools ?? [{ from: turn.from, to: turn.from }];
  for (const [index, tool] of tools.entries()) {
    const id = `toolu_${sequence}_${index}`;
    events.push({
      type: "assistant",
      timestamp: at(tool.from, day),
      message: {
        id: message,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [
          { type: "text", text: SECRET_TEXT },
          {
            type: "tool_use",
            id,
            name: tool.tool ?? "Bash",
            input: { command: tool.command ?? `echo ${SECRET_TEXT}` },
          },
        ],
      },
    });
    if (tool.to !== undefined)
      events.push({
        type: "user",
        timestamp: at(tool.to, day),
        message: {
          content: [
            { type: "tool_result", tool_use_id: id, content: SECRET_TEXT },
          ],
        },
      });
  }
  const last = {
    type: "assistant",
    timestamp: at(turn.to, day),
    message: { id: message, content: [{ type: "text", text: SECRET_TEXT }] },
  };
  const stream = [
    { type: "system", subtype: "init" },
    ...events,
    last,
    ...(turn.unfinished
      ? []
      : [{ type: "result", duration_ms: (turn.to - turn.from) * 1000 }]),
  ];
  return { stream, transcript: events };
}

async function writeRun(root: string, index: number, run: Run) {
  const day = run.day ?? DAY;
  const operation = run.operation ?? "implement";
  const task =
    operation === "review"
      ? `review-acme-app-pr-${index}`
      : `github-acme-app-issue-${index}`;
  const runId = `run-${index}`;
  const folder = join(root, task);
  const session = join(folder, "claude-sessions", "-runtime-repository");
  await mkdir(session, { recursive: true });
  await writeFile(
    join(folder, "coordinator-lifecycle.jsonl"),
    lines([
      { at: at(0, day), event: "run-started", runId },
      ...(run.unended
        ? []
        : [{ at: at(run.seconds ?? 100, day), event: "run-ended", runId }]),
    ]),
  );
  await writeFile(
    join(folder, `run-summary-${runId}.json`),
    JSON.stringify({
      runId,
      operation,
      target: { repo: "acme/app", number: index },
      phases: [],
    }),
  );
  const transcript: unknown[] = [];
  for (const turn of run.turns ?? []) {
    const records = turnRecords(turn, day);
    transcript.push(...records.transcript);
    if (!turn.missing)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
      await writeFile(
        join(folder, `${task}-${turn.name}.stream.jsonl`),
        lines(records.stream),
      );
  }
  await writeFile(join(session, `session-${index}.jsonl`), lines(transcript));
  for (const [number, check] of (run.checks ?? []).entries()) {
    const attempt = String(number + 1).padStart(3, "0");
    const [from, to] = check.setup;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
    await writeFile(
      join(
        folder,
        `${task}-setup-checks-run-${runId}-pid-1-attempt-${attempt}-command-01.json`,
      ),
      JSON.stringify({
        scope: "checks",
        command: SECRET_TEXT,
        startedAt: at(from, day),
        finishedAt: at(to, day),
      }),
    );
    const file = join(folder, `check-attempt-${attempt}-check-01.stdout`);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
    await writeFile(file, SECRET_TEXT);
    const ended = new Date(at(check.to, day));
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
    await utimes(file, ended, ended);
  }
}

async function diagnostics(...runs: Run[]) {
  const root = await mkdtemp(join(tmpdir(), "command-report-phases-"));
  for (const [index, run] of runs.entries())
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture runs are written in order.
    await writeRun(root, index, run);
  return root;
}

const range = { since: "2026-12-20", until: "2026-12-27" };
const report = async (...runs: Run[]) =>
  buildReport({ diagnostics: await diagnostics(...runs), ...range });

async function phasesOf(operation: "implement" | "review", ...runs: Run[]) {
  const built = await report(...runs);
  const found = built.phases.find((one) => one.operation === operation);
  assert.ok(found);
  return found;
}

const secondsByPhase = (
  period: Awaited<ReturnType<typeof phasesOf>>["current"],
) =>
  Object.fromEntries(
    Object.entries(period.phases).map(([phase, time]) => [phase, time.seconds]),
  );

test("places each turn by the name the coordinator gave its stream file", async () => {
  const { current } = await phasesOf("implement", {
    seconds: 100,
    turns: [
      { name: "implementation-1", from: 10, to: 30 },
      { name: "review-1-standards", from: 30, to: 34 },
      { name: "review-1", from: 34, to: 37 },
      { name: "review-1-correction-check", from: 37, to: 42 },
      { name: "review-1-continuation", from: 42, to: 44 },
      { name: "review-1-correction-fix", from: 44, to: 60 },
      { name: "review-1-correction-retake", from: 60, to: 67 },
    ],
  });
  assert.deepEqual(secondsByPhase(current), {
    writing: 20,
    reviewing: 14,
    fixing: 16,
    checks: 0,
    other: 50,
    unknown: 0,
  });
});

test("splits each phase into model time, tests and checks, and other, counting overlapping calls once", async () => {
  const { current } = await phasesOf("implement", {
    seconds: 100,
    turns: [
      {
        name: "implementation-1",
        from: 0,
        to: 100,
        tools: [
          { from: 10, to: 40, command: "npm test" },
          { from: 20, to: 50, command: "npm run lint | tail -5" },
          { from: 30, to: 60, command: "git status" },
          { from: 70, to: 75, tool: "Read" },
        ],
      },
    ],
  });
  assert.deepEqual(current.phases.writing, {
    seconds: 100,
    own: 45,
    checks: 40,
    other: 15,
  });
});

test("times the coordinator's checks from their setup to the last check file, and the parts add up", async () => {
  const { current } = await phasesOf("review", {
    operation: "review",
    seconds: 100,
    turns: [
      { name: "review-1", from: 30, to: 50 },
      { name: "review-1-correction-fix", from: 50, to: 60 },
    ],
    checks: [
      { setup: [2, 5], to: 25 },
      { setup: [62, 65], to: 80 },
    ],
  });
  assert.deepEqual(secondsByPhase(current), {
    writing: 0,
    reviewing: 20,
    fixing: 10,
    checks: 35,
    other: 35,
    unknown: 0,
  });
  assert.equal(current.seconds, 100);
});

test("shows a turn with an unrecognised name as unknown", async () => {
  const { current } = await phasesOf("implement", {
    seconds: 100,
    turns: [
      { name: "implementation-1", from: 0, to: 40 },
      { name: "review-1-correction-ponder", from: 40, to: 70 },
    ],
  });
  assert.equal(current.phases.unknown.seconds, 30);
  assert.equal(current.phases.reviewing.seconds, 0);
  assert.equal(current.phases.other.seconds, 30);
});

test("counts missing evidence and leaves the time it cannot place unknown", async () => {
  const { current } = await phasesOf(
    "implement",
    // A turn whose stream file is gone.
    {
      seconds: 100,
      turns: [
        { name: "implementation-1", from: 10, to: 40 },
        { name: "review-1", from: 40, to: 70, missing: true },
      ],
    },
    // A turn that never returned a result.
    {
      seconds: 100,
      turns: [{ name: "implementation-1", from: 0, to: 40, unfinished: true }],
    },
    // A run that never ended.
    { unended: true, turns: [{ name: "implementation-1", from: 0, to: 40 }] },
  );
  assert.equal(current.runs, 2);
  assert.equal(current.unended, 1);
  assert.equal(current.incomplete, 2);
  assert.equal(current.phases.unknown.seconds, 70 + 60);
  assert.equal(current.phases.other.seconds, 0);
});

test("says not recorded, never zero, for a period with no runs", async () => {
  const built = await report({
    turns: [{ name: "implementation-1", from: 0, to: 40 }],
  });
  const text = renderReport(built);
  assert.match(text, /## Time by phase/u);
  assert.match(
    text,
    /\| Writing the change \| 40 s \| 40\.0% \| not recorded \| not recorded \|/u,
  );
  assert.match(text, /### Review\n\nnot recorded/u);
});

test("writes a self-contained page from the same figures, with no transcript text", async () => {
  const built = await report({
    seconds: 100,
    turns: [
      { name: "implementation-1", from: 0, to: 40 },
      {
        name: "review-1",
        from: 40,
        to: 60,
        tools: [{ from: 41, to: 51, command: `npm test ${SECRET_TEXT}` }],
      },
    ],
  });
  const html = renderHtml(built);
  assert.match(html, /^<!doctype html>/u);
  assert.match(html, /Writing the change[\s\S]*40\.0%/u);
  assert.match(html, /prefers-color-scheme: dark/u);
  assert.doesNotMatch(html, /https?:|<script|<link|@import|url\(/u);
  assert.ok(!html.includes(SECRET_TEXT));
  assert.ok(!renderReport(built).includes(SECRET_TEXT));
});

test("--html writes the page and nothing else", async () => {
  const root = await diagnostics({
    turns: [{ name: "implementation-1", from: 0, to: 40 }],
  });
  const out = await mkdtemp(join(tmpdir(), "command-report-page-"));
  const page = join(out, "phases.html");
  const options = parseArguments(
    ["--since", range.since, "--diagnostics", root, "--html", page],
    range.until,
  );
  const printed = await runCommandReport(options);
  assert.match(printed, /## Time by phase/u);
  assert.deepEqual(await readdir(out), ["phases.html"]);
  assert.match(await readFile(page, "utf8"), /Writing the change/u);
});

test("counts a wait for a background task as other, not as the model's time", async () => {
  const root = await diagnostics({
    seconds: 100,
    turns: [{ name: "implementation-1", from: 0, to: 20 }],
  });
  // The task wakes the model: a second part of the same turn's stream.
  await appendFile(
    join(root, TASK, `${TASK}-implementation-1.stream.jsonl`),
    lines([
      { type: "system", subtype: "init" },
      {
        type: "assistant",
        timestamp: at(90),
        message: { id: "msg_woken", content: [] },
      },
      { type: "result", duration_ms: 10_000 },
    ]),
  );
  const built = await buildReport({ diagnostics: root, ...range });
  assert.deepEqual(built.phases[0]?.current.phases.writing, {
    seconds: 90,
    own: 30,
    checks: 0,
    other: 60,
  });
});

test("does not print zero for a phase when some of a period's time is unknown", async () => {
  const built = await report({
    seconds: 100,
    turns: [{ name: "implementation-1", from: 0, to: 40, unfinished: true }],
  });
  const text = renderReport(built);
  assert.match(
    text,
    /\| Fixing what the review found \| not recorded \| not recorded \|/u,
  );
  assert.match(renderHtml(built), /Fixing what[\s\S]*?not recorded/u);
});

test("marks a run incomplete for a stream file with no timed line", async () => {
  const root = await diagnostics({
    seconds: 100,
    turns: [{ name: "implementation-1", from: 0, to: 40 }],
  });
  // As a provider whose lines carry no timestamp would write.
  const stream = join(root, TASK, `${TASK}-review-1.stream.jsonl`);
  await writeFile(stream, lines([{ type: "item.completed" }]));
  const written = new Date(at(70));
  await utimes(stream, written, written);
  const built = await buildReport({ diagnostics: root, ...range });
  assert.equal(built.phases[0]?.current.incomplete, 1);
  assert.equal(built.phases[0]?.current.phases.unknown.seconds, 60);
});

test("marks a run incomplete for a checks setup that no check file follows", async () => {
  const root = await diagnostics({
    seconds: 100,
    turns: [{ name: "implementation-1", from: 0, to: 40 }],
  });
  await writeFile(
    join(
      root,
      TASK,
      `${TASK}-setup-checks-run-run-0-pid-1-attempt-001-command-01.json`,
    ),
    JSON.stringify({ scope: "checks", startedAt: at(45), finishedAt: at(50) }),
  );
  const built = await buildReport({ diagnostics: root, ...range });
  assert.equal(built.phases[0]?.current.incomplete, 1);
  assert.equal(built.phases[0]?.current.phases.unknown.seconds, 55);
});

test("refuses --html anywhere that would write in the diagnostics folder", async () => {
  const root = await diagnostics({});
  const out = await mkdtemp(join(tmpdir(), "command-report-page-"));
  await symlink(root, join(out, "folder"));
  await symlink(
    join(root, TASK, "coordinator-lifecycle.jsonl"),
    join(out, "file.html"),
  );
  for (const page of [
    join(root, "..page.html"),
    join(out, "folder", "page.html"),
    join(out, "file.html"),
  ])
    assert.throws(
      () =>
        parseArguments(
          ["--since", range.since, "--diagnostics", root, "--html", page],
          range.until,
        ),
      /--html is a file outside the diagnostics folder/u,
      page,
    );
});

test("gives the previous period's split in the page too", async () => {
  const built = await report(
    { seconds: 100, turns: [{ name: "implementation-1", from: 0, to: 40 }] },
    {
      day: "2026-12-14",
      seconds: 100,
      turns: [{ name: "implementation-1", from: 0, to: 70 }],
    },
  );
  assert.match(renderHtml(built), /previous: model 70\.0%/u);
});
