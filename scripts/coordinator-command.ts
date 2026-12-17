import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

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
  ];
  // Optional telemetry: the loader parses the private env file as data and
  // gives only this command the Langfuse keys.
  return env.LANGFUSE_ENV_FILE
    ? [
        "scripts/with-langfuse-env.mjs",
        env.LANGFUSE_ENV_FILE,
        "--",
        "node",
        ...cli,
      ]
    : cli;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const child = spawn(process.execPath, coordinatorArgs(process.env), {
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 128 : 1);
  });
}
