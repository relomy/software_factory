// The coordinator command of a forwarded operation, for the factory_ops receiver workflow, which runs it from this
// checkout (docs/ci.md, "Forwarded requests"): `node scripts/coordinator-command.ts <implement|explore|review>` builds
// the command from the environment the workflow passes and spawns it without a shell. Nothing here reads a file or
// prints a value; the Langfuse env file is only named, and `scripts/with-langfuse-env.mjs` reads it.
//
// Environment: FACTORY_REPOSITORY (`owner/repo`), FACTORY_NUMBER, FACTORY_CHECKOUT (absolute source checkout),
// FACTORY_APP_KEY_FILE, FACTORY_APP_CLIENT_ID, FACTORY_APP_SLUG, FACTORY_DEADLINE_MINUTES; optional
// FACTORY_CLAUDE_TOKEN_FILE and FACTORY_LANGFUSE_ENV_FILE.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isRepositoryName } from "./repository-name.ts";

export type CoordinatorOperation = "implement" | "explore" | "review";
type Environment = Record<string, string | undefined>;

export interface CoordinatorCommand {
  command: string;
  args: string[];
}

const OPERATIONS = ["implement", "explore", "review"];
const COORDINATOR = fileURLToPath(
  new URL("../coordinator/cli.ts", import.meta.url),
);
const LANGFUSE_WRAPPER = fileURLToPath(
  new URL("./with-langfuse-env.mjs", import.meta.url),
);

function required(env: Environment, name: string) {
  const value = env[name];
  if (!value || /[\r\n\0]/u.test(value)) throw new Error(`${name} is required`);
  return value;
}

function positiveInteger(env: Environment, name: string) {
  const value = required(env, name);
  if (!/^[1-9][0-9]{0,8}$/u.test(value))
    throw new Error(`${name} must be a positive integer`);
  return value;
}

/** The command and arguments that run `operation` through the coordinator, from the workflow's environment. */
export function buildCoordinatorCommand(
  operation: string,
  env: Environment,
  node = process.execPath,
): CoordinatorCommand {
  if (!OPERATIONS.includes(operation))
    throw new Error(`Unsupported operation: ${operation}`);
  if (!isRepositoryName(required(env, "FACTORY_REPOSITORY")))
    throw new Error("FACTORY_REPOSITORY must be owner/repo");
  const number = positiveInteger(env, "FACTORY_NUMBER");
  const deadline = positiveInteger(env, "FACTORY_DEADLINE_MINUTES");
  const checkout = required(env, "FACTORY_CHECKOUT");
  if (!isAbsolute(checkout))
    throw new Error("FACTORY_CHECKOUT must be an absolute path");
  const target =
    operation === "review"
      ? ["review", "--pr", number, "--repo", checkout]
      : operation === "explore"
        ? ["explore", "--repo", checkout, "--issue", number]
        : ["run", "--repo", checkout, "--issue", number];
  const coordinatorArgs = [
    COORDINATOR,
    ...target,
    "--runner",
    "sandcastle",
    ...["--writer-app-key-file", required(env, "FACTORY_APP_KEY_FILE")],
    ...["--writer-app-client-id", required(env, "FACTORY_APP_CLIENT_ID")],
    ...["--writer-app-slug", required(env, "FACTORY_APP_SLUG")],
    ...(env.FACTORY_CLAUDE_TOKEN_FILE
      ? ["--claude-token-file", env.FACTORY_CLAUDE_TOKEN_FILE]
      : []),
    "--deadline-minutes",
    deadline,
    ...(operation === "implement" ? ["--route-saved-state"] : []),
  ];
  const langfuse = env.FACTORY_LANGFUSE_ENV_FILE;
  return langfuse
    ? {
        command: node,
        args: [LANGFUSE_WRAPPER, langfuse, "--", node, ...coordinatorArgs],
      }
    : { command: node, args: coordinatorArgs };
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { command, args } = buildCoordinatorCommand(
      process.argv[2] ?? "",
      process.env,
    );
    spawn(command, args, { stdio: "inherit", shell: false }).on(
      "exit",
      (code, signal) => {
        process.exitCode = code ?? (signal ? 1 : 0);
      },
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "invalid request"}\n`,
    );
    process.exitCode = 2;
  }
}
