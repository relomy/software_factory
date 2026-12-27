import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelCommandsRecord } from "../coordinator/model-commands.ts";
import type { RunSummary } from "../coordinator/run-summary.ts";
import { buildReport, parseArguments, renderReport } from "./command-report.ts";

// Every transcript here is made up; none is copied from a run.
interface Call {
  command?: string;
  tool?: string;
  input?: Record<string, unknown>;
  seconds?: number;
  output?: string;
  isError?: boolean;
}

interface Run {
  task?: string;
  runId?: string;
  day?: string;
  repo?: string;
  calls: Call[];
  codex?: boolean;
  summary?: boolean;
}

let sequence = 0;

const lines = (records: unknown[]) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

function transcript(day: string, calls: Call[]) {
  let at = Date.parse(`${day}T10:00:00.000Z`);
  return calls.flatMap((call) => {
    sequence += 1;
    const id = `toolu_${sequence}`;
    const start = new Date(at).toISOString();
    at += (call.seconds ?? 1) * 1000;
    return [
      {
        type: "assistant",
        timestamp: start,
        message: {
          id: `msg_${sequence}`,
          usage: { input_tokens: 10, output_tokens: 10 },
          content: [
            {
              type: "tool_use",
              id,
              name: call.tool ?? "Bash",
              input: call.input ?? { command: call.command },
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: new Date(at).toISOString(),
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              is_error: call.isError ?? false,
              content: call.output ?? "ok",
            },
          ],
        },
      },
    ];
  });
}

async function diagnostics(...runs: Run[]) {
  const root = await mkdtemp(join(tmpdir(), "command-report-"));
  for (const [index, run] of runs.entries()) {
    const day = run.day ?? "2026-12-22";
    const runId = run.runId ?? `run-${index}`;
    const folder = join(root, run.task ?? `github-acme-app-issue-${index}`);
    const session = join(folder, "claude-sessions", "-runtime-repository");
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
    await mkdir(session, { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
    await writeFile(
      join(folder, "coordinator-lifecycle.jsonl"),
      lines([{ at: `${day}T09:59:00.000Z`, event: "run-started", runId }]),
    );
    if (run.summary !== false)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Fixture files are written in order.
      await writeFile(
        join(folder, `run-summary-${runId}.json`),
        JSON.stringify({
          runId,
          target: { repo: run.repo ?? "acme/app", number: index },
          phases: [
            {
              modelCommands: run.codex
                ? [{ provider: "codex", commands: [] }]
                : [],
            },
          ],
        } satisfies Pick<RunSummary, "runId" | "target"> & {
          phases: { modelCommands: ModelCommandsRecord[] }[];
        }),
      );
    // oxlint-disable-next-line eslint/no-await-in-loop -- Fixtures are written one run at a time.
    await writeFile(
      join(session, `session-${index}.jsonl`),
      lines(transcript(day, run.calls)),
    );
  }
  return root;
}

const range = { since: "2026-12-20", until: "2026-12-27" };

async function report(root: string, repo?: string) {
  const built = await buildReport({ diagnostics: root, ...range, repo });
  return { built, text: renderReport(built) };
}

const commandNamed = (
  built: Awaited<ReturnType<typeof buildReport>>,
  name: string,
) => built.repositories[0]?.commands.find((row) => row.name === name);

test("groups repeats of a command across paths, test files and output filters", async () => {
  const root = await diagnostics({
    calls: [
      {
        command:
          "cd /srv/x/repository && node scripts/run-unit-tests.mjs a.test.ts 2>&1 | tail -20",
        seconds: 10,
      },
      {
        command:
          "node /srv/x/repository/scripts/run-unit-tests.mjs coordinator/b.test.ts c.test.ts",
        seconds: 30,
        isError: true,
        output: "Exit code 1\nboom",
      },
    ],
  });
  const { built } = await report(root);
  const row = commandNamed(built, "node scripts/run-unit-tests.mjs <test>");
  assert.equal(row?.times, 2);
  assert.equal(row?.totalSeconds, 40);
  assert.equal(row?.medianSeconds, 20);
  assert.equal(row?.slowestSeconds, 30);
  assert.equal(row?.failed, 1);
  assert.equal(row?.unknown, 1);
});

test("gives a chain's time to its one slow command and lists two slow commands as a combination", async () => {
  const root = await diagnostics({
    calls: [
      { command: "git add -A && npm run lint", seconds: 5 },
      { command: "npm run lint && npm test", seconds: 100 },
      { command: "ls; cat a.txt", seconds: 1 },
      { command: "npm run check", seconds: 20 },
    ],
  });
  const { built, text } = await report(root);
  assert.equal(commandNamed(built, "npm run lint")?.totalSeconds, 5);
  assert.equal(
    commandNamed(built, "npm run lint + npm test")?.totalSeconds,
    100,
  );
  assert.equal(commandNamed(built, "npm test"), undefined);
  assert.equal(commandNamed(built, "npm run check")?.times, 1);
  assert.deepEqual(
    built.current.chains.map(({ kind, calls, seconds }) => [
      kind,
      calls,
      seconds,
    ]),
    [
      ["one real command", 1, 20],
      ["chain of quick commands", 1, 1],
      ["chain with one slow command", 1, 5],
      ["chain with two or more slow commands", 1, 100],
    ],
  );
  assert.match(text, /two or more slow commands.*79%/u);
});

test("does not read the text of a heredoc as commands", async () => {
  const root = await diagnostics({
    calls: [
      {
        command:
          "cat > notes.md <<'EOF'\nnpm test && npm run build\nEOF\nnpm run lint",
      },
    ],
  });
  const { built, text } = await report(root);
  assert.equal(commandNamed(built, "npm run lint")?.times, 1);
  assert.doesNotMatch(text, /npm run build/u);
});

test("counts a hidden exit status as unknown unless pipefail is set", async () => {
  const root = await diagnostics({
    calls: [
      { command: "npm test | tail -5" },
      { command: "set -o pipefail; npm test | tail -5" },
      { command: "npm test; echo done" },
      { command: "npm test && echo done" },
    ],
  });
  const { built } = await report(root);
  const row = commandNamed(built, "npm test");
  assert.equal(row?.times, 4);
  assert.equal(row?.unknown, 2);
  assert.equal(row?.failed, 0);
});

test("lists the most repeated errors under fixed names", async () => {
  const sed = 'sed: 1: "x": command c expects \\ followed by text';
  const root = await diagnostics({
    calls: [
      { command: "sed -i 's/a/b/' file.txt", output: sed },
      { command: "sed -i 's/a/b/' other.txt | head", output: sed },
      // A file that quotes the message is not the error.
      { command: "cat log.txt", output: sed },
      {
        command: "mkdir /opt/x",
        isError: true,
        output: "Exit code 1\nmkdir: /opt/x: Operation not permitted",
      },
      {
        tool: "bash",
        input: {},
        isError: true,
        output: "<tool_use_error>Error: No such tool available: bash.",
      },
    ],
  });
  const { built, text } = await report(root);
  assert.deepEqual(
    built.errors.map(({ name, count }) => [name, count]),
    [
      ["GNU-only sed syntax on macOS sed", 2],
      ["call to a tool that does not exist: bash", 1],
      ["operation not permitted (sandbox refusal)", 1],
    ],
  );
  assert.match(text, /GNU-only sed syntax/u);
});

test("prints no output, file content, credential or private identifier", async () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  const root = await diagnostics({
    calls: [
      {
        command: `GH_TOKEN=${token} curl -H "Authorization: Bearer ${token}" https://user:hunter2@internal.example/x`,
        output: `SECRET-OUTPUT someone@example.com ${token}`,
        isError: true,
      },
      { command: `npm run ${token}` },
      { command: `${token} --password=hunter2` },
      { command: "/Users/someone/private-tool someone@example.com" },
      { command: "git commit -m 'private note about a customer'" },
      { command: "node scripts/sk-abcdefghijklmnopqrstuvwxyz.mjs 10.1.2.3" },
      {
        tool: "Read",
        input: { file_path: "/Users/someone/secret-plan.md" },
        output: "PRIVATE FILE BODY",
      },
      {
        tool: `evil ${token}`,
        input: {},
        isError: true,
        output: `<tool_use_error>Error: No such tool available: ${token}.`,
      },
    ],
    repo: "acme/app",
  });
  const { built, text } = await report(root);
  const everything = text + JSON.stringify(built);
  for (const leak of [
    "ghp_",
    "hunter2",
    "internal.example",
    "someone",
    "private note",
    "customer",
    "SECRET-OUTPUT",
    "PRIVATE FILE BODY",
    "secret-plan",
    "sk-abc",
    "10.1.2.3",
  ])
    assert.ok(!everything.includes(leak), `${leak} reached the output`);
});

test("compares with the previous period and says when it has no or partial evidence", async () => {
  const calls = [{ command: "npm test", seconds: 10 }];
  const none = await report(await diagnostics({ calls }));
  assert.match(none.text, /previous period.*no evidence/iu);

  const partial = await report(
    await diagnostics({ calls }, { day: "2026-12-18", calls }),
  );
  assert.match(partial.text, /previous period.*partial evidence/iu);
  assert.equal(commandNamed(partial.built, "npm test")?.previousTimes, 1);
  assert.equal(partial.built.previous.since, "2026-12-12");
  assert.equal(partial.built.previous.until, "2026-12-19");
});

test("filters by repository and marks what it could not read", async () => {
  const root = await diagnostics(
    { calls: [{ command: "npm test" }], repo: "acme/app" },
    { calls: [{ command: "npm run other" }], repo: "acme/lib" },
    { calls: [], codex: true, repo: "acme/app" },
    { calls: [{ command: "npm ci" }], summary: false },
  );
  await symlink(
    "/etc/hosts",
    join(root, "github-acme-app-issue-0", "claude-sessions", "link.jsonl"),
  );
  const all = await report(root);
  assert.equal(all.built.current.coverage.runs, 4);
  assert.equal(all.built.current.coverage.runsWithoutSummary, 1);
  assert.equal(all.built.current.coverage.codexSessions, 1);
  assert.ok(all.built.repositories.some(({ name }) => name === "not recorded"));
  assert.match(all.text, /Codex sessions are not covered/u);
  const one = await report(root, "Acme/Lib");
  assert.deepEqual(
    one.built.repositories.map(({ name }) => name),
    ["acme/lib"],
  );
  assert.doesNotMatch(one.text, /npm test/u);
});

test("ranks tool calls by estimated tokens", async () => {
  const root = await diagnostics({
    calls: [
      {
        tool: "Read",
        input: { file_path: "a" },
        output: "x".repeat(24_500),
      },
      { command: "npm test" },
    ],
  });
  const { built, text } = await report(root);
  assert.equal(built.costliest[0]?.name, "Read (text)");
  // 12 input and 10,000 result characters-to-tokens, re-read by one later request.
  assert.ok((built.costliest[0]?.tokens ?? 0) > 20_000);
  assert.match(text, /estimate/iu);
});

test("reads command-line arguments", () => {
  assert.deepEqual(
    parseArguments(["--since", "2026-12-20"], "2026-12-27").until,
    "2026-12-27",
  );
  assert.throws(() => parseArguments([], "2026-12-27"), /--since/u);
  assert.throws(
    () => parseArguments(["--since", "yesterday"], "2026-12-27"),
    /YYYY-MM-DD/u,
  );
});

test("reads the commands after a quoted command substitution", async () => {
  const root = await diagnostics({
    calls: [{ command: 'cd "$(git rev-parse --show-toplevel)"; npm test' }],
  });
  const { built } = await report(root);
  assert.equal(commandNamed(built, "npm test")?.times, 1);
});

test("names a wait as a wait, and a loop variable as a name", async () => {
  const root = await diagnostics({
    calls: [
      { command: "sleep 100; tail -5 full.log", seconds: 101 },
      { command: 'for s in lint typecheck; do npm run "$s"; done' },
      { command: "node scripts/run-unit-tests.mjs $(cat list.txt)" },
    ],
  });
  const { built } = await report(root);
  assert.equal(commandNamed(built, "sleep + tail <file>")?.times, 1);
  assert.equal(commandNamed(built, "npm run <name>")?.times, 1);
  assert.equal(
    commandNamed(built, "node scripts/run-unit-tests.mjs <computed>")?.times,
    1,
  );
});

test("prints no argument as a subcommand, script or module name", async () => {
  const root = await diagnostics({
    calls: [
      { command: "npm --otp Secretpw publish" },
      { command: "npm --token hunterTwo publish" },
      { command: "gh -H hunterTwo api x" },
      { command: "gh --hostname git.acme.internal pr list" },
      { command: "pnpm --filter acme-web test" },
      { command: "git --work-tree clientX log" },
      { command: "git glpat-AbCdEfGh1234" },
      { command: "git a1b2c3d4-e5f6-7890-abcd-ef1234567890" },
      { command: "python3 -m AcmeSecret" },
      { command: "node ../../AcmeClient/run.js" },
      { command: "KEYS=(git hunterTwo)" },
      { command: "cat <<'END-OF'\nnpm run AcmePrivate\nEND-OF\nnpm run lint" },
      { command: "npm run AcmePrivate && make AcmeTarget" },
    ],
  });
  const { built, text } = await report(root);
  assert.doesNotMatch(
    text + JSON.stringify(built),
    /Secretpw|hunterTwo|acme(?!\/app)|clientX|glpat|a1b2c3d4/iu,
  );
});

test("sees the slow command behind a wrapper, a shell string or a flag's value", async () => {
  const names: Record<string, string> = {
    "rtk bypass npm test": "npm test",
    "bash -lc 'npm test | tail'": "npm test",
    "echo a | xargs -n 1 npm test": "npm test",
    "timeout -s KILL 5 npm test": "npm test",
    "pnpm --filter x test": "pnpm test --filter",
    "node --import tsx scripts/a.ts": "node scripts/a.ts",
    "pnpm exec vitest run": "pnpm exec vitest",
    "bash -e scripts/check.sh": "bash scripts/check.sh",
    "cat <<\\EOF\nnpm run build\nEOF\nnpm run lint": "npm run lint",
  };
  for (const [command, name] of Object.entries(names)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- One report per command, so each name is its own.
    const { built } = await report(await diagnostics({ calls: [{ command }] }));
    assert.equal(built.repositories[0]?.commands[0]?.name, name, command);
  }
});

test("counts a command sent to the background with & as unknown", async () => {
  const root = await diagnostics({ calls: [{ command: "npm test &" }] });
  const { built } = await report(root);
  assert.equal(commandNamed(built, "npm test")?.unknown, 1);
});

test("shows what is not recorded as not recorded, never zero", async () => {
  const root = await diagnostics({
    calls: [{ command: "npm test" }],
    repo: "acme/app",
  });
  await writeFile(
    join(root, "github-acme-app-issue-0", "claude-sessions", "open.jsonl"),
    lines([
      {
        type: "assistant",
        timestamp: "2026-12-22T11:00:00.000Z",
        message: {
          id: "msg_open",
          usage: { input_tokens: 1 },
          content: [
            {
              type: "tool_use",
              id: "toolu_open",
              name: "Bash",
              input: { command: "npm run build" },
            },
          ],
        },
      },
    ]),
  );
  const { built, text } = await report(root);
  assert.equal(commandNamed(built, "npm run build")?.totalSeconds, null);
  assert.match(text, /npm run build.*not recorded \(not recorded\)/u);
});

test("rejects a day that does not exist", () => {
  assert.throws(
    () => parseArguments(["--since", "2026-02-30"], "2026-12-27"),
    /YYYY-MM-DD/u,
  );
});
