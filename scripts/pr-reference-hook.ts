// Claude Code PreToolUse hook (#602): checks pull request body issue references
// on `gh pr create`, `gh pr edit` and `gh pr merge`, with the rule from
// `pr-issue-references.mjs`. Registered in `.claude/settings.json`.
//
// Contract: the hook JSON arrives on stdin. Exit 2 blocks the command and
// shows stderr to the model; any other exit allows it. Every failure to check
// (no auth, API error, unreadable file, a body the shell expands) allows with a
// stderr warning, because the CI step still checks the body on each push.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseGhPrCommands, type GhPrCommand } from "./gh-pr-command.ts";
import {
  checkIssueReferences,
  createApi,
  createIsPullRequest,
  unmarkedReferenceMessage,
} from "./pr-issue-references.mjs";
import { errorMessageText } from "../coordinator/error-output.ts";

export interface HookDependencies {
  readFile: (path: string) => string;
  // The current body of the pull request `gh pr merge` names.
  fetchPullRequestBody: (command: GhPrCommand) => Promise<string>;
  // Whether `#number` is a pull request, in the command's repository.
  isPullRequest: (number: number, command: GhPrCommand) => Promise<boolean>;
}

export interface HookDecision {
  // One message per unmarked `#N`; non-empty means block.
  blocked: string[];
  // Checks that could not run; the command is allowed.
  warnings: string[];
}

const describe = (failure: unknown): string => errorMessageText(failure).trim();

// The bodies to check for one command: its own text for create and edit, the
// pull request's current body for merge.
async function bodiesOf(
  command: GhPrCommand,
  dependencies: HookDependencies,
  warnings: string[],
): Promise<string[]> {
  if (command.action === "merge") {
    try {
      return [await dependencies.fetchPullRequestBody(command)];
    } catch (failure) {
      warnings.push(
        `could not read the pull request body for gh pr merge: ${describe(failure)}`,
      );
      return [];
    }
  }
  const bodies: string[] = [];
  for (const source of command.bodies) {
    try {
      if (source.kind === "text") bodies.push(source.text);
      else if (source.kind === "file")
        bodies.push(dependencies.readFile(source.path));
      else
        warnings.push(
          `could not check gh pr ${command.action}: ${source.reason}`,
        );
    } catch (failure) {
      warnings.push(
        `could not read the body of gh pr ${command.action}: ${describe(failure)}`,
      );
    }
  }
  return bodies;
}

async function checkBody(
  body: string,
  command: GhPrCommand,
  dependencies: HookDependencies,
): Promise<HookDecision> {
  try {
    const invalid = await checkIssueReferences(body, (number: number) =>
      dependencies.isPullRequest(number, command),
    );
    const hint =
      command.action === "merge"
        ? " Edit the pull request body, then merge again."
        : "";
    return {
      blocked: [...new Set(invalid)].map(
        (number) =>
          `Blocked gh pr ${command.action}: ${unmarkedReferenceMessage(number)}${hint}`,
      ),
      warnings: [],
    };
  } catch (failure) {
    return {
      blocked: [],
      warnings: [
        `could not look up an issue reference for gh pr ${command.action}: ${describe(failure)}`,
      ],
    };
  }
}

export async function decide(
  commandLine: string,
  cwd: string,
  dependencies: HookDependencies,
): Promise<HookDecision> {
  const decisions = await Promise.all(
    parseGhPrCommands(commandLine, cwd).map(async (command) => {
      const warnings: string[] = [];
      const bodies = await bodiesOf(command, dependencies, warnings);
      const checks = await Promise.all(
        bodies.map((body) => checkBody(body, command, dependencies)),
      );
      return checks.concat({ blocked: [], warnings });
    }),
  );
  const all = decisions.flat();
  return {
    blocked: all.flatMap((decision) => decision.blocked),
    warnings: all.flatMap((decision) => decision.warnings),
  };
}

const gh = promisify(execFile);

async function ghOutput(args: string[], cwd: string): Promise<string> {
  const { stdout } = await gh("gh", args, { cwd });
  return stdout.trim();
}

const targetArguments = (command: GhPrCommand): string[] => [
  ...(command.target === undefined ? [] : [command.target]),
  ...(command.repo === undefined ? [] : ["--repo", command.repo]),
];

// Issue lookups share one repository and token per command line.
function ghIsPullRequest(): HookDependencies["isPullRequest"] {
  const lookups = new Map<
    string,
    Promise<(number: number) => Promise<boolean>>
  >();
  return async (number, command) => {
    const key = `${command.directory}\0${command.repo ?? ""}`;
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = (async () => {
        const repository =
          command.repo ??
          (await ghOutput(
            [
              "repo",
              "view",
              "--json",
              "nameWithOwner",
              "--jq",
              ".nameWithOwner",
            ],
            command.directory,
          ));
        const token = await ghOutput(["auth", "token"], command.directory);
        return createIsPullRequest(
          createApi({ GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token }),
          { tokenSet: Boolean(token) },
        ) as (number: number) => Promise<boolean>;
      })();
      lookups.set(key, lookup);
    }
    return (await lookup)(number);
  };
}

export const ghDependencies: HookDependencies = {
  readFile: (path) => readFileSync(path, "utf8"),
  fetchPullRequestBody: (command) =>
    ghOutput(
      [
        "pr",
        "view",
        ...targetArguments(command),
        "--json",
        "body",
        "--jq",
        ".body",
      ],
      command.directory,
    ),
  isPullRequest: ghIsPullRequest(),
};

interface HookInput {
  tool_name?: unknown;
  tool_input?: { command?: unknown };
  cwd?: unknown;
}

// Returns the exit code: 2 blocks, 0 allows.
export async function runHook(
  stdin: string,
  dependencies: HookDependencies,
  error: (message: string) => void,
): Promise<number> {
  let input: HookInput;
  try {
    input = JSON.parse(stdin) as HookInput;
  } catch (failure) {
    error(
      `pr-reference-hook: ignoring unreadable hook input: ${describe(failure)}`,
    );
    return 0;
  }
  const command = input.tool_input?.command;
  if (input.tool_name !== "Bash" || typeof command !== "string") return 0;
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const decision = await decide(command, cwd, dependencies);
  for (const warning of decision.warnings)
    error(
      `pr-reference-hook: ${warning}; allowing, CI checks the body on each push.`,
    );
  for (const message of decision.blocked) error(message);
  return decision.blocked.length ? 2 : 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await runHook(
    readFileSync(0, "utf8"),
    ghDependencies,
    console.error,
  );
}
