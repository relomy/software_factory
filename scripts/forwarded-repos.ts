import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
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
      readonly checkoutVariable: string;
      readonly writerTokenFileVariable: string;
    }
  >
> = {
  "relomy/dk_dashboard": {
    operations: ["implement", "explore", "review"],
    checkoutVariable: "FACTORY_DASHBOARD_CHECKOUT",
    writerTokenFileVariable: "FACTORY_DASHBOARD_WRITER_TOKEN_FILE",
  },
  "relomy/dk_results": {
    operations: ["implement", "explore", "review"],
    checkoutVariable: "FACTORY_RESULTS_CHECKOUT",
    writerTokenFileVariable: "FACTORY_RESULTS_WRITER_TOKEN_FILE",
  },
};

function registeredRepo(repository: string, operation: string) {
  const entry = Object.hasOwn(forwardedRepos, repository)
    ? forwardedRepos[repository]
    : undefined;
  return entry?.operations.includes(operation) ? entry : undefined;
}

export function isForwardedRequest(repository: string, operation: string) {
  return registeredRepo(repository, operation) !== undefined;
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
    if (!value || !isAbsolute(value) || /[\r\n]/u.test(value))
      throw new Error(
        `Set the repository variable ${name} to an absolute path on the runner for ${repository}`
      );
    return value;
  }
  return {
    checkout: absolutePath(entry.checkoutVariable),
    writerTokenFile: absolutePath(entry.writerTokenFileVariable),
  };
}

// Prints the step outputs for the workflow to append to $GITHUB_OUTPUT.
function main({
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
  const { checkout, writerTokenFile } = resolveForwardedRepo(
    repository,
    operation,
    variables as Record<string, string | undefined>
  );
  process.stdout.write(
    `checkout=${checkout}\nwriter_token_file=${writerTokenFile}\n`
  );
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
