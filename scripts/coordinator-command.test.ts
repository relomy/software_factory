import assert from "node:assert/strict";
import test from "node:test";
import { parseOptions } from "../coordinator/cli-options.ts";
import { parseUpdateBranchArguments } from "../coordinator/update-branch.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRunRecordOutput } from "../coordinator/actions-summary.ts";
import { composeRunRecord } from "../coordinator/run-record.ts";
import { coordinatorArgs, needsOwnerWarning } from "./coordinator-command.ts";

const env = {
  OPERATION: "review",
  NUMBER: "5",
  FORWARDED_CHECKOUT: "/served-repo",
  HOME: "/home/factory",
  CLAUDE_TOKEN_FILE: "/private dir/token",
  APP_KEY_FILE: "/private key.pem",
  APP_CLIENT_ID: "Iv23fixtureclient",
  APP_SLUG: "fixture-app",
};

function expected(command: string, target: string, extra: string[] = []) {
  return [
    "coordinator/cli.ts",
    command,
    target,
    "5",
    "--repo",
    "/served-repo",
    "--runner",
    "sandcastle",
    "--deadline-minutes",
    "30",
    "--codex-home",
    "/home/factory/.local/share/software-factory/codex-home",
    "--claude-token-file",
    "/private dir/token",
    "--unattended",
    "--writer-app-key-file",
    "/private key.pem",
    "--writer-app-client-id",
    "Iv23fixtureclient",
    "--writer-app-slug",
    "fixture-app",
    ...extra,
  ];
}

test("the command names no model and passes both credentials, whatever the operation", () => {
  for (const [operation, command, target, extra] of [
    ["implement", "run", "--issue", ["--route-saved-state"]],
    ["explore", "explore", "--issue", []],
    ["review", "review", "--pr", []],
    ["update-branch", "update-branch", "--pr", []],
  ] as const)
    assert.deepEqual(
      coordinatorArgs({ ...env, OPERATION: operation }),
      expected(command, target, [...extra]),
    );
});

test("an Implement run names the review ledger only once the operator turns the hand-over on", () => {
  const implement = { ...env, OPERATION: "implement" };
  assert.ok(!coordinatorArgs(implement).includes("--automatic-review-ledger"));
  assert.deepEqual(
    coordinatorArgs({ ...implement, AUTO_REVIEW_HANDOFF: "1" }).slice(-2),
    [
      "--automatic-review-ledger",
      "/home/factory/.local/share/software-factory/auto-review/reviews.jsonl",
    ],
  );
  assert.deepEqual(
    coordinatorArgs({
      ...implement,
      AUTO_REVIEW_HANDOFF: "1",
      AUTO_REVIEW_LEDGER: "/ledger.jsonl",
    }).slice(-2),
    ["--automatic-review-ledger", "/ledger.jsonl"],
  );
  assert.ok(
    !coordinatorArgs({
      ...env,
      OPERATION: "review",
      AUTO_REVIEW_HANDOFF: "1",
    }).includes("--automatic-review-ledger"),
  );
  assert.equal(
    parseOptions(["--automatic-review-ledger", "/ledger.jsonl"])
      .automaticReviewLedger,
    "/ledger.jsonl",
  );
});

test("a set Langfuse env file wraps the coordinator with the loader", () => {
  assert.deepEqual(
    coordinatorArgs({ ...env, LANGFUSE_ENV_FILE: "/synthetic/env" }),
    [
      "scripts/with-langfuse-env.ts",
      "/synthetic/env",
      "--",
      "node",
      ...expected("review", "--pr"),
    ],
  );
  assert.equal(
    coordinatorArgs({ ...env, LANGFUSE_ENV_FILE: "" })[0],
    "coordinator/cli.ts",
  );
});

test("an unknown operation or a missing input throws", () => {
  assert.throws(
    () => coordinatorArgs({ ...env, OPERATION: "triage" }),
    /Unknown operation/,
  );
  assert.throws(
    () => coordinatorArgs({ ...env, FORWARDED_CHECKOUT: "" }),
    /FORWARDED_CHECKOUT/,
  );
});

test("the receiver's Actions run id and attempt reach the coordinator", () => {
  assert.deepEqual(
    coordinatorArgs({ ...env, GITHUB_RUN_ID: "99", GITHUB_RUN_ATTEMPT: "2" }),
    expected("review", "--pr", [
      "--actions-run-id",
      "99",
      "--actions-run-attempt",
      "2",
    ]),
  );
});

test("a run outside Actions passes no Actions run", () => {
  assert.deepEqual(coordinatorArgs(env), expected("review", "--pr"));
});

test("only a Review carries the receiver's Actions run (Explore's parser rejects the flags)", () => {
  for (const operation of ["implement", "explore", "update-branch"])
    assert.ok(
      !coordinatorArgs({
        ...env,
        OPERATION: operation,
        GITHUB_RUN_ID: "99",
        GITHUB_RUN_ATTEMPT: "2",
      }).some((argument) => argument.startsWith("--actions-run")),
      operation,
    );
});

// The writer session consumes `--unattended` and the three App options before the command parses its own.
const WRITER_OPTIONS = [
  "--writer-app-key-file",
  "--writer-app-client-id",
  "--writer-app-slug",
];
function afterWriterSession(args: string[]) {
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--unattended") continue;
    if (WRITER_OPTIONS.includes(args[index]!)) index += 1;
    else rest.push(args[index]!);
  }
  return rest;
}

test("update-branch accepts exactly the arguments the receiver builds, with no Review or Implement flag", () => {
  const args = coordinatorArgs({ ...env, OPERATION: "update-branch" });
  assert.ok(!args.includes("--route-saved-state"));
  assert.ok(!args.some((argument) => argument.startsWith("--actions-run")));
  // `cli.ts update-branch <rest>`: the real parsers throw on any flag they do not accept.
  const { pullRequest, runArguments } = parseUpdateBranchArguments(
    afterWriterSession(args).slice(2),
  );
  assert.equal(pullRequest, 5);
  const options = parseOptions(runArguments);
  assert.equal(options.repositoryPath, "/served-repo");
  assert.equal(options.runner, "sandcastle");
  assert.equal(options.deadlineMinutes, 30);
  assert.equal(options.claudeTokenFile, "/private dir/token");
});

// The record is composed from the saved record `update-branch.ts` writes, and carried as the receiver's job output.
test("the needs-you warning of an update-branch run says pull request", async () => {
  const directory = mkdtempSync(join(tmpdir(), "warning-"));
  try {
    const output = join(directory, "output");
    await writeRunRecordOutput(
      composeRunRecord({
        kind: "update-branch",
        taskId: "update-branch-5-ab",
        runId: "update-branch-5-ab",
        repo: "owner/repo",
        pullRequest: 5,
        updateBranch: { conflictResolved: false, outcome: "needs-human" },
      }),
      {
        env: {
          GITHUB_OUTPUT: output,
          GITHUB_ACTIONS: "true",
          FACTORY_ACTIONS_SUMMARY: "1",
        },
      },
    );
    const warning = needsOwnerWarning(3, {
      GITHUB_ACTIONS: "true",
      GITHUB_OUTPUT: output,
    });
    assert.match(
      warning ?? "",
      /update-branch run for owner\/repo#5 needs you/u,
    );
    assert.match(warning ?? "", /comment on the pull request/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
