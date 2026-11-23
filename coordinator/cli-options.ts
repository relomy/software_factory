// The CLI option grammar: which flags `main` accepts, and the flag combinations the route flags forbid.
export interface CliOptions {
  runner: string;
  deadlineMinutes: number;
  task?: string;
  stateDir?: string;
  repositoryPath?: string;
  issue?: number;
  sourceIssue?: string;
  branch?: string;
  model?: string;
  provider?: string;
  codexHome?: string;
  claudeTokenFile?: string;
  resumeChecks?: boolean;
  recoverPublication?: boolean;
  routeSavedState?: boolean;
  reviewPullRequest?: number;
  noWriters?: boolean;
  implementFromMain?: boolean;
  intervention?: string;
}

export function validateRouteFlagUsage(options: CliOptions) {
  if (
    options.routeSavedState &&
    (!options.repositoryPath ||
      !Number.isSafeInteger(options.issue) ||
      options.issue! < 1 ||
      options.noWriters ||
      options.resumeChecks ||
      options.recoverPublication)
  )
    throw new Error(
      "--route-saved-state requires --issue and --repo with publication writers and cannot be combined with --recover-publication or --resume-checks"
    );
}

export function parseOptions(args: string[]): CliOptions {
  const options: CliOptions = {
    runner: "fixture",
    deadlineMinutes: 15,
  };
  const setters = new Map<string, (value: string) => unknown>([
    ["--task", (value) => (options.task = value)],
    ["--state-dir", (value) => (options.stateDir = value)],
    ["--runner", (value) => (options.runner = value)],
    ["--repo", (value) => (options.repositoryPath = value)],
    ["--issue", (value) => (options.issue = Number(value))],
    ["--source-issue", (value) => (options.sourceIssue = value)],
    ["--branch", (value) => (options.branch = value)],
    ["--model", (value) => (options.model = value)],
    ["--provider", (value) => (options.provider = value)],
    ["--codex-home", (value) => (options.codexHome = value)],
    ["--claude-token-file", (value) => (options.claudeTokenFile = value)],
    [
      "--deadline-minutes",
      (value) => (options.deadlineMinutes = Number(value)),
    ],
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index] as string;
    if (option === "--resume-checks") {
      options.resumeChecks = true;
      continue;
    }
    if (option === "--recover-publication") {
      options.recoverPublication = true;
      continue;
    }
    if (option === "--route-saved-state") {
      options.routeSavedState = true;
      continue;
    }
    if (option === "--review-pr") {
      const value = args[index + 1];
      if (!value || value.startsWith("--"))
        throw new Error("--review-pr requires a pull request number");
      options.reviewPullRequest = Number(value);
      index += 1;
      continue;
    }
    if (option === "--no-writers") {
      options.noWriters = true;
      continue;
    }
    if (option === "--implement-from-main") {
      options.implementFromMain = true;
      continue;
    }
    if (option === "--intervention") {
      const value = args[index + 1];
      if (!value || value.startsWith("--"))
        throw new Error("--intervention requires a short operator note");
      options.intervention = value;
      index += 1;
      continue;
    }
    const setOption = setters.get(option);
    if (!setOption) throw new Error(`Unknown option: ${option}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error(`${option} requires a value`);
    setOption(value);
    index += 1;
  }
  return options;
}
