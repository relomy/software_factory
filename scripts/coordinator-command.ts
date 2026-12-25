import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  RUN_RECORD_OUTPUT_PREFIX,
  RUN_RECORD_SCHEMA,
  runRecordOutputJson,
  type RunRecord,
} from "../coordinator/run-record.ts";

// Assembles and runs the coordinator command for the receiver's steps ("Run the
// coordinator" and "Run the automatic review" in .github/workflows/factory.yml),
// so the argument assembly lives in one place and the workflow shell stays a
// thin entry point. Inputs arrive only through the environment.

const operations = {
  implement: {
    command: "run",
    target: "--issue",
    extra: ["--route-saved-state"],
  },
  explore: { command: "explore", target: "--issue", extra: [] },
  review: { command: "review", target: "--pr", extra: [] },
  "update-branch": { command: "update-branch", target: "--pr", extra: [] },
} as const;

const required = (env: NodeJS.ProcessEnv, name: string) => {
  const value = env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

/** The arguments to `node` that run the coordinator, wrapped by the Langfuse loader when its env file is set. */
export function coordinatorArgs(env: NodeJS.ProcessEnv) {
  const operation = required(env, "OPERATION");
  if (!Object.hasOwn(operations, operation))
    throw new Error(`Unknown operation "${operation}".`);
  const { command, target, extra } =
    operations[operation as keyof typeof operations];
  const cli = [
    "coordinator/cli.ts",
    command,
    target,
    required(env, "NUMBER"),
    "--repo",
    required(env, "FORWARDED_CHECKOUT"),
    "--runner",
    "sandcastle",
    "--deadline-minutes",
    "30",
    "--codex-home",
    `${required(env, "HOME")}/.local/share/software-factory/codex-home`,
    "--claude-token-file",
    required(env, "CLAUDE_TOKEN_FILE"),
    // Every request writes as the App. The runner holds no gh login or writer token.
    "--unattended",
    "--writer-app-key-file",
    required(env, "APP_KEY_FILE"),
    "--writer-app-client-id",
    required(env, "APP_CLIENT_ID"),
    "--writer-app-slug",
    required(env, "APP_SLUG"),
    ...extra,
    // An Implement run keeps `agent:in-progress` on its pull request for the automatic review that follows it, and the
    // receiver's step for a review that never starts removes it. Off until the operator sets AUTO_REVIEW_HANDOFF=1, so
    // no label is left that nothing removes. The ledger is the one `scripts/auto-review.ts` reads.
    ...(operation === "implement" && env.AUTO_REVIEW_HANDOFF === "1"
      ? [
          "--automatic-review-ledger",
          env.AUTO_REVIEW_LEDGER ||
            `${required(env, "HOME")}/.local/share/software-factory/auto-review/reviews.jsonl`,
        ]
      : []),
    // The receiver's own Actions run, so the Review's diagnostics name it. Only a Review takes it: Explore's parser rejects it.
    ...(operation === "review" && env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT
      ? [
          "--actions-run-id",
          env.GITHUB_RUN_ID,
          "--actions-run-attempt",
          env.GITHUB_RUN_ATTEMPT,
        ]
      : []),
  ];
  // Optional telemetry: the loader parses the private env file as data and
  // gives only this command the Langfuse keys.
  return env.LANGFUSE_ENV_FILE
    ? [
        "scripts/with-langfuse-env.ts",
        env.LANGFUSE_ENV_FILE,
        "--",
        "node",
        ...cli,
      ]
    : cli;
}

const NEEDS_HUMAN_EXIT = 3;

const escapeData = (text: string) =>
  text.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");

/**
 * The `::warning` line for an exit 3 that means "needs you", or undefined when
 * the exit must stay as it is. Only a `needs-human` record whose stop category
 * is `human-question` qualifies; any doubt keeps the child's code. The record
 * is the `run-record=` line `writeRunRecordOutput` (coordinator/actions-summary.ts)
 * appends to `GITHUB_OUTPUT`, with the fields of `composeRunRecord`
 * (coordinator/run-record.ts).
 */
export function needsOwnerWarning(code: number | null, env: NodeJS.ProcessEnv) {
  if (code !== NEEDS_HUMAN_EXIT) return undefined;
  if (env.GITHUB_ACTIONS !== "true" || !env.GITHUB_OUTPUT) return undefined;
  let text: string;
  try {
    text = readFileSync(env.GITHUB_OUTPUT, "utf8");
  } catch {
    return undefined;
  }
  const line = text
    .split("\n")
    .filter((entry) => entry.startsWith(RUN_RECORD_OUTPUT_PREFIX))
    .at(-1);
  if (line === undefined) return undefined;
  let record: Partial<RunRecord>;
  try {
    record = JSON.parse(runRecordOutputJson(line)) as Partial<RunRecord>;
  } catch {
    return undefined;
  }
  if (
    typeof record !== "object" ||
    record === null ||
    record.schema !== RUN_RECORD_SCHEMA ||
    record.status !== "needs-human" ||
    record.stopCategory !== "human-question"
  )
    return undefined;
  const { operation, target } = record;
  const where = target?.repository
    ? `${target.repository}#${target.number ?? "?"}`
    : "the target";
  const carrier =
    operation === "review" || operation === "update-branch"
      ? "pull request"
      : "issue";
  const message =
    `The ${operation ?? "factory"} run for ${where} needs you, it did not fail. ` +
    `See the factory's report comment on the ${carrier} and its agent:needs-attention label.`;
  return `::warning title=Factory run needs you::${escapeData(message)}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const child = spawn(process.execPath, coordinatorArgs(process.env), {
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    const warning = needsOwnerWarning(code, process.env);
    // GitHub reads an annotation only at the start of a line, and the child's output may end without a newline.
    if (warning !== undefined) console.log(`\n${warning}`);
    process.exitCode = warning !== undefined ? 0 : (code ?? (signal ? 128 : 1));
  });
}
