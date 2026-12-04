import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// The one list of repositories that may forward a request label to the Factory
// workflow. The receiver script, the workflow's "Resolve the forwarded
// repository" step, the tests and docs/ci.md all derive from it (a test fails
// on drift). To enable an operation or onboard a repository, edit this object.
// It imports only Node built-ins so the workflow can run it right after
// checking out main, before dependencies are installed.
export const forwardedRepos: Readonly<
  Record<
    string,
    {
      readonly operations: readonly string[];
      readonly writerTokenFileVariable?: string;
    }
  >
> = {
  "relomy/dk_dashboard": {
    operations: ["implement", "explore", "review"],
    writerTokenFileVariable: "FACTORY_DASHBOARD_WRITER_TOKEN_FILE",
  },
  "relomy/dk_results": {
    operations: ["implement", "explore", "review"],
  },
};

// Where a served repository's source checkout lives on the runner: one per repository, derived from the home
// directory and `owner/repo`. The receiver creates it on the first request (scripts/forwarded-request.ts).
export function standardCheckoutPath(repository: string, home?: string) {
  if (!home || !isAbsolute(home) || /[\r\n]/u.test(home))
    throw new Error("The runner's home directory must be an absolute path");
  return join(home, ".local/share/software-factory/checkouts", repository);
}

function registeredRepo(repository: string, operation: string) {
  const entry = Object.hasOwn(forwardedRepos, repository)
    ? forwardedRepos[repository]
    : undefined;
  return entry?.operations.includes(operation) ? entry : undefined;
}

export function isForwardedRequest(repository: string, operation: string) {
  return registeredRepo(repository, operation) !== undefined;
}

export function usesAppWriter(repository: string, operation: string) {
  const entry = registeredRepo(repository, operation);
  return entry !== undefined && entry.writerTokenFileVariable === undefined;
}

export function resolveForwardedRepo(
  repository: string,
  operation: string,
  variables: Readonly<Record<string, string | undefined>>
) {
  const entry = registeredRepo(repository, operation);
  if (!entry) throw new Error("Unsupported forwarded factory request");
  function absolutePath(name: string) {
    const value = variables[name];
    if (
      typeof value !== "string" ||
      !isAbsolute(value) ||
      /[\r\n]/u.test(value)
    )
      throw new Error(
        `Set the repository variable ${name} to an absolute path on the runner for ${repository}`
      );
    return value;
  }
  function publicIdentifier(name: string) {
    const value = variables[name];
    if (typeof value !== "string" || !value.trim() || /[\r\n]/u.test(value))
      throw new Error(`Set the repository variable ${name} for ${repository}`);
    return value;
  }
  if (entry.writerTokenFileVariable)
    return { writerTokenFile: absolutePath(entry.writerTokenFileVariable) };
  return {
    appKeyFile: absolutePath("FACTORY_APP_KEY_FILE"),
    appClientId: publicIdentifier("FACTORY_APP_CLIENT_ID"),
    appSlug: publicIdentifier("FACTORY_APP_SLUG"),
  };
}

// Prints the step outputs for the workflow to append to $GITHUB_OUTPUT.
function main({
  HOME: home,
  TARGET_REPO: repository = "",
  OPERATION: operation = "",
  FORWARDED_VARS: variablesJson = "",
}: NodeJS.ProcessEnv) {
  let variables: unknown;
  try {
    variables = JSON.parse(variablesJson);
  } catch {
    throw new Error("The repository variables were not readable");
  }
  if (typeof variables !== "object" || variables === null)
    throw new Error("The repository variables were not readable");
  const config = resolveForwardedRepo(
    repository,
    operation,
    variables as Record<string, string | undefined>
  );
  const lines = [`checkout=${standardCheckoutPath(repository, home)}`];
  if (config.writerTokenFile)
    lines.push(`writer_token_file=${config.writerTokenFile}`);
  else
    lines.push(
      `app_key_file=${config.appKeyFile}`,
      `app_client_id=${config.appClientId}`,
      `app_slug=${config.appSlug}`
    );
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.env);
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Forwarded repository resolution failed"
    );
    process.exitCode = 1;
  }
}
