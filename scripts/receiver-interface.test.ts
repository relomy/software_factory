import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  composeRunRecord,
  RUN_RECORD_SCHEMA,
  runRecordOutputLine,
} from "../coordinator/run-record.ts";
import {
  REASON_KIND_LIST,
  readRunOutcome,
  stopCategoryOf,
} from "../coordinator/run-outcome-read.ts";
import { coordinatorArgs } from "./coordinator-command.ts";
import { childEnv } from "./test-support/child-env.ts";

// The interface the receiver workflow (`factory.yml` in relomy/factory_ops) runs from this checkout: the script paths
// below, then for the two helpers the CLI verbs, the environment variable names, the `pr=` step output, the
// `::warning::` annotations, the ledger path and its row fields, and the exit codes. The scripts run as the workflow
// runs them: a subprocess in the checkout, with only these variables set. `coordinator-command.ts` also prints one
// `::warning title=...::...` annotation, and exits 0, when the coordinator exits 3 under GitHub Actions and the run
// record in the file `GITHUB_OUTPUT` names says the run needs the owner (stop category `human-question`).
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
// String literals on purpose, not derived from an import or a `new URL`: a rename that rewrites every importer must
// still fail here.
const RECEIVER_SCRIPT_PATHS = [
  "scripts/factory-checkout-refresh.ts",
  "scripts/forwarded-request.ts",
  "scripts/coordinator-command.ts",
  "scripts/auto-review.ts",
];
const COORDINATOR_COMMAND = fileURLToPath(
  new URL("./coordinator-command.ts", import.meta.url),
);
const AUTO_REVIEW = fileURLToPath(new URL("./auto-review.ts", import.meta.url));
const repo = "owner/served-repo";
const factoryOpsFirst = (what: string) =>
  `${what}: factory_ops' receiver runs it by path from this checkout, so factory_ops must change first. ` +
  "To remove it, stop the workflow calling it, merge that, then delete it here and drop it from RECEIVER_SCRIPT_PATHS. " +
  "To rename it, add the new path to RECEIVER_SCRIPT_PATHS beside the old one, switch factory_ops to the new path, " +
  "then remove the old path and drop it from the list.";
const implementRecord = JSON.stringify({
  schema: 2,
  operation: "implement",
  target: { repository: "owner/served-repo", number: 9 },
  pullRequest: 1060,
});
const reviewRecord = JSON.stringify({
  schema: 2,
  operation: "review",
  review: {
    findings: 4,
    fixed: 2,
    requiredUnresolved: 1,
    optionalDeclined: 2,
    inferredDeferred: 3,
    downgradedTested: 0,
    unnamedBarriers: 0,
    allInferred: false,
    testFileCheck: "unlisted",
    held: true,
  },
});

function scratch(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "receiver-interface-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function autoReview(
  dir: string,
  verb: string[],
  env: Record<string, string>,
  { ledger = true } = {},
) {
  return spawnSync(process.execPath, [AUTO_REVIEW, ...verb], {
    cwd: dir,
    encoding: "utf8",
    env: childEnv({
      PATH: process.env.PATH,
      HOME: dir,
      ...(ledger ? { AUTO_REVIEW_LEDGER: join(dir, "reviews.jsonl") } : {}),
      ...env,
    }),
  });
}

test("plan writes pr=<n> to GITHUB_OUTPUT, or an empty pr= when nothing is planned", (t) => {
  const dir = scratch(t);
  const output = join(dir, "output");
  const planned = autoReview(dir, ["plan"], {
    TARGET_REPO: repo,
    IMPLEMENT_RECORD: implementRecord,
    GITHUB_OUTPUT: output,
  });
  assert.equal(planned.status, 0, planned.stderr);
  assert.equal(readFileSync(output, "utf8"), "pr=1060\n");

  const none = join(dir, "none");
  const skipped = autoReview(dir, ["plan"], {
    TARGET_REPO: repo,
    IMPLEMENT_RECORD: JSON.stringify({
      schema: 2,
      operation: "implement",
      pullRequest: null,
    }),
    GITHUB_OUTPUT: none,
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(readFileSync(none, "utf8"), "pr=\n");
});

test("an empty Implement record is a ::warning:: annotation, not a failure", (t) => {
  const dir = scratch(t);
  const result = autoReview(dir, ["plan"], {
    TARGET_REPO: repo,
    IMPLEMENT_RECORD: "",
    GITHUB_OUTPUT: join(dir, "output"),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^::warning::/mu);
});

test("start then record append the ledger's started and finished rows", (t) => {
  const dir = scratch(t);
  const env = { TARGET_REPO: repo, REVIEW_PR: "1060" };
  assert.equal(autoReview(dir, ["start"], env).status, 0);
  const done = autoReview(dir, ["record"], {
    ...env,
    REVIEW_OUTCOME: "success",
    REVIEW_RECORD: reviewRecord,
  });
  assert.equal(done.status, 0, done.stderr);
  const [started, finished] = readFileSync(join(dir, "reviews.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(Object.keys(started ?? {}), [
    "repo",
    "pr",
    "event",
    "startedAt",
  ]);
  assert.deepEqual(
    { ...finished, startedAt: 0, endedAt: 0, durationMs: 0 },
    {
      repo,
      pr: 1060,
      event: "finished",
      startedAt: 0,
      endedAt: 0,
      durationMs: 0,
      outcome: "success",
      requiredUnresolved: 1,
      optionalDeclined: 2,
      inferredDeferred: 3,
      held: true,
      findings: 4,
      fixed: 2,
    },
  );
});

test("record after a failed start is a ::warning:: annotation and writes nothing", (t) => {
  const dir = scratch(t);
  const result = autoReview(dir, ["record"], {
    TARGET_REPO: repo,
    REVIEW_PR: "5",
    REVIEW_OUTCOME: "failure",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^::warning::/mu);
});

test("without AUTO_REVIEW_LEDGER the ledger is auto-review/reviews.jsonl under the home share directory", (t) => {
  const dir = scratch(t);
  autoReview(
    dir,
    ["start"],
    { TARGET_REPO: repo, REVIEW_PR: "7" },
    { ledger: false },
  );
  const text = readFileSync(
    join(dir, ".local/share/software-factory/auto-review/reviews.jsonl"),
    "utf8",
  );
  assert.equal((JSON.parse(text) as { pr: number }).pr, 7);
});

test("an unknown verb, a bare call or a bad repository or number exits non-zero", (t) => {
  const dir = scratch(t);
  assert.notEqual(autoReview(dir, ["bogus"], {}).status, 0);
  assert.notEqual(autoReview(dir, [], {}).status, 0);
  assert.notEqual(
    autoReview(dir, ["start"], { TARGET_REPO: "owner", REVIEW_PR: "5" }).status,
    0,
  );
  assert.notEqual(
    autoReview(dir, ["start"], { TARGET_REPO: repo, REVIEW_PR: "x" }).status,
    0,
  );
});

// A stand-in for coordinator/cli.ts in the working directory, where the script looks for it: it records its argv and
// the environment's STUB_EXIT, announces itself and exits on SIGTERM with 7.
function stubCoordinator(dir: string) {
  mkdirSync(join(dir, "coordinator"));
  writeFileSync(
    join(dir, "coordinator/cli.ts"),
    `import { writeFileSync } from "node:fs";
writeFileSync("argv.json", JSON.stringify(process.argv.slice(2)));
process.on("SIGTERM", () => process.exit(7));
if (process.env.STUB_STDOUT) process.stdout.write(process.env.STUB_STDOUT);
if (process.env.STUB_EXIT) process.exit(Number(process.env.STUB_EXIT));
console.log("ready");
setInterval(() => {}, 1000);
`,
  );
}
const coordinatorEnv = (dir: string, extra: Record<string, string> = {}) =>
  childEnv({
    PATH: process.env.PATH,
    HOME: "/home/factory",
    OPERATION: "implement",
    NUMBER: "12",
    FORWARDED_CHECKOUT: "/served-repo",
    APP_KEY_FILE: "/key.pem",
    APP_CLIENT_ID: "Iv23fixture",
    APP_SLUG: "fixture-app",
    CLAUDE_TOKEN_FILE: "/token",
    ...extra,
  });

test("coordinator-command takes no arguments and runs the coordinator from the working directory; exit 3 without a record stays 3", (t) => {
  const dir = scratch(t);
  stubCoordinator(dir);
  const result = spawnSync(process.execPath, [COORDINATOR_COMMAND], {
    cwd: dir,
    encoding: "utf8",
    env: coordinatorEnv(dir, { STUB_EXIT: "3" }),
  });
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "argv.json"), "utf8")), [
    ...["run", "--issue", "12", "--repo", "/served-repo"],
    ...["--runner", "sandcastle", "--deadline-minutes", "30"],
    ...[
      "--codex-home",
      "/home/factory/.local/share/software-factory/codex-home",
    ],
    ...["--claude-token-file", "/token", "--unattended"],
    ...["--writer-app-key-file", "/key.pem"],
    ...["--writer-app-client-id", "Iv23fixture"],
    ...["--writer-app-slug", "fixture-app"],
    "--route-saved-state",
  ]);
});

const runStub = (
  dir: string,
  exit: number,
  extra: Record<string, string> = {},
) =>
  spawnSync(process.execPath, [COORDINATOR_COMMAND], {
    cwd: dir,
    encoding: "utf8",
    env: coordinatorEnv(dir, { STUB_EXIT: String(exit), ...extra }),
  });

test("coordinator-command passes the exit code through for 0, 1, 2, 3 without a record, and 4", (t) => {
  const dir = scratch(t);
  stubCoordinator(dir);
  for (const code of [0, 1, 2, 3, 4]) {
    const result = runStub(dir, code);
    assert.equal(result.status, code);
    assert.doesNotMatch(result.stdout, /::warning/u);
  }
});

const recordFor = (state: Record<string, unknown>) =>
  composeRunRecord({
    taskId: "task-1",
    pullRequestReview: { number: 12 },
    activityTarget: {
      repo: "owner/served-repo",
      number: 12,
      kind: "pull-request",
    },
    ...state,
  });
const actionsEnv = (dir: string, output: string) => ({
  GITHUB_ACTIONS: "true",
  GITHUB_OUTPUT: output,
  HOME: dir,
});
function exitThree(
  t: test.TestContext,
  content: string | null,
  env: Record<string, string | undefined> = {},
) {
  const dir = scratch(t);
  stubCoordinator(dir);
  const output = join(dir, "output");
  if (content !== null) writeFileSync(output, content);
  const merged: Record<string, string> = { ...actionsEnv(dir, output) };
  for (const [name, value] of Object.entries(env))
    if (value === undefined) delete merged[name];
    else merged[name] = value;
  return { dir, result: runStub(dir, 3, merged) };
}

test("exit 3 with a human-question record is green with a warning naming the run and where to look", (t) => {
  const record = recordFor({ status: "needs-human", reasonKind: "question" });
  const { result } = exitThree(t, `${runRecordOutputLine(record)}\n`);
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout
    .split("\n")
    .find((text) => text.startsWith("::warning"));
  assert.ok(line, result.stdout);
  assert.match(line, /review/u);
  assert.match(line, /owner\/served-repo#12/u);
  assert.match(line, /report comment/u);
  assert.match(line, /agent:needs-attention/u);
});

test("the warning starts its own line when the coordinator's output ends without a newline", (t) => {
  const record = recordFor({ status: "needs-human", reasonKind: "question" });
  const { result } = exitThree(t, `${runRecordOutputLine(record)}\n`, {
    STUB_STDOUT: "last words",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^last words\n::warning title=/u);
});

test("the warning escapes %, carriage return and newline even from a hand-written record value", (t) => {
  // composeRunRecord keeps only closed repository names; the escape is the second line of defence.
  const record = recordFor({ status: "needs-human", reasonKind: "question" });
  const forged = {
    ...record,
    target: { repository: "owner/re%po\r\nname", number: 12 },
  };
  const { result } = exitThree(t, `${runRecordOutputLine(forged)}\n`);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split("\n").filter((x) => x !== "");
  assert.equal(lines.length, 1, result.stdout);
  assert.match(lines[0] ?? "", /^::warning title=[^:]*::/u);
  assert.match(lines[0] ?? "", /owner\/re%25po%0D%0Aname#12/u);
});

const NEEDS_HUMAN_KINDS = [
  ...REASON_KIND_LIST,
  "invalid-result",
  "before-reason-kinds",
  "some-unknown-kind",
];
for (const kind of NEEDS_HUMAN_KINDS) {
  test(`needs-human/${kind}: exit 3 is green with a warning exactly when the stop category is human-question`, (t) => {
    const saved =
      kind === "before-reason-kinds"
        ? { status: "needs-human" }
        : { status: "needs-human", reasonKind: kind };
    const record = recordFor(saved);
    const green = stopCategoryOf(readRunOutcome(saved)) === "human-question";
    assert.equal(record.stopCategory === "human-question", green);
    const { result } = exitThree(t, `${runRecordOutputLine(record)}\n`);
    assert.equal(result.status, green ? 0 : 3, result.stderr);
    assert.equal(/^::warning/mu.test(result.stdout), green);
  });
}

test("a failure code stays a failure with a human-question record present", (t) => {
  const record = recordFor({ status: "needs-human", reasonKind: "question" });
  for (const code of [1, 2, 4]) {
    const dir = scratch(t);
    stubCoordinator(dir);
    const output = join(dir, "output");
    writeFileSync(output, `${runRecordOutputLine(record)}\n`);
    const result = runStub(dir, code, actionsEnv(dir, output));
    assert.equal(result.status, code);
    assert.doesNotMatch(result.stdout, /::warning/u);
  }
  const dir = scratch(t);
  stubCoordinator(dir);
  const output = join(dir, "output");
  writeFileSync(output, `${runRecordOutputLine(record)}\n`);
  const zero = runStub(dir, 0, actionsEnv(dir, output));
  assert.equal(zero.status, 0);
  assert.doesNotMatch(zero.stdout, /::warning/u);
});

test("exit 3 stays 3 with no warning when the record cannot be trusted", (t) => {
  const good = runRecordOutputLine(
    recordFor({ status: "needs-human", reasonKind: "question" }),
  );
  const fault = runRecordOutputLine(
    recordFor({ status: "needs-human", reasonKind: "invalid-pr-text" }),
  );
  const otherSchema = good.replace(
    `"schema":${RUN_RECORD_SCHEMA}`,
    `"schema":${RUN_RECORD_SCHEMA + 1}`,
  );
  const fallback = runRecordOutputLine({
    ...recordFor({ status: "needs-human", reasonKind: "question" }),
    status: null,
  });
  const cases: [string, string | null, Record<string, string | undefined>][] = [
    ["no GITHUB_OUTPUT", `${good}\n`, { GITHUB_OUTPUT: undefined }],
    ["no GITHUB_ACTIONS", `${good}\n`, { GITHUB_ACTIONS: undefined }],
    ["GITHUB_ACTIONS not true", `${good}\n`, { GITHUB_ACTIONS: "false" }],
    ["missing file", null, {}],
    ["empty file", "", {}],
    ["no record line", "pr=5\n", {}],
    ["not JSON", "run-record={nope\n", {}],
    ["other schema", `${otherSchema}\n`, {}],
    ["fallback record", `${fallback}\n`, {}],
    ["last record line is a fault", `${good}\n${fault}\n`, {}],
  ];
  for (const [name, content, env] of cases) {
    const { result } = exitThree(t, content, env);
    assert.equal(result.status, 3, name);
    assert.doesNotMatch(result.stdout, /::warning/u, name);
  }
});

test("the last record line decides", (t) => {
  const question = runRecordOutputLine(
    recordFor({ status: "needs-human", reasonKind: "question" }),
  );
  const fault = runRecordOutputLine(
    recordFor({ status: "needs-human", reasonKind: "invalid-pr-text" }),
  );
  const { result } = exitThree(t, `${fault}\n${question}\n`);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^::warning/mu);
});

test("coordinator-command names the missing variable and exits non-zero", (t) => {
  const dir = scratch(t);
  stubCoordinator(dir);
  for (const name of ["OPERATION", "NUMBER", "CLAUDE_TOKEN_FILE"]) {
    const env = coordinatorEnv(dir);
    delete env[name];
    const result = spawnSync(process.execPath, [COORDINATOR_COMMAND], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, new RegExp(name), name);
  }
});

test("coordinator-command forwards SIGTERM to the coordinator and exits with its code", async (t) => {
  const dir = scratch(t);
  stubCoordinator(dir);
  const child = spawn(process.execPath, [COORDINATOR_COMMAND], {
    cwd: dir,
    env: coordinatorEnv(dir),
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolve) =>
    child.stdout.on("data", (data: Buffer) => {
      if (String(data).includes("ready")) resolve();
    }),
  );
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(code, 7);
});

test("every script path factory_ops' receiver runs, and its npm setup script, exists in this checkout", () => {
  for (const path of RECEIVER_SCRIPT_PATHS) {
    const file = join(repositoryRoot, path);
    assert.ok(
      existsSync(file) && statSync(file).isFile(),
      factoryOpsFirst(path),
    );
  }
  const manifest = JSON.parse(
    readFileSync(join(repositoryRoot, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  assert.ok(
    typeof manifest.scripts?.setup === "string",
    factoryOpsFirst("package.json script `setup` (npm run setup)"),
  );
});

test("every script path coordinator-command spawns exists, with and without the Langfuse wrapper", (t) => {
  const env = coordinatorEnv(scratch(t));
  const scriptPaths = (args: string[]) =>
    args.filter((arg) => /^(scripts|coordinator)\/.*\.[cm]?[jt]s$/u.test(arg));
  const plain = scriptPaths(coordinatorArgs(env));
  const wrapped = scriptPaths(
    coordinatorArgs({ ...env, LANGFUSE_ENV_FILE: "/langfuse.env" }),
  );
  assert.ok(plain.length >= 1, "the plain call names no script path");
  assert.equal(wrapped.length, plain.length + 1);
  for (const path of wrapped)
    assert.ok(
      existsSync(join(repositoryRoot, path)),
      `${path} is spawned by coordinatorArgs but is not a file in this checkout`,
    );
});
