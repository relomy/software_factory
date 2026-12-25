// The CLI option grammar: which flags `main` accepts, and the flag combinations the route flags forbid.
export interface ModelSelection {
  provider?: string;
  model?: string;
}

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
  modelSelection?: ModelSelection | null;
  // `request footer` or `default for <operation>`; absent when the flags named the model.
  modelSelectionSource?: string | undefined;
  codexHome?: string;
  claudeTokenFile?: string;
  resumeChecks?: boolean;
  recoverPublication?: boolean;
  routeSavedState?: boolean;
  reviewPullRequest?: number;
  noWriters?: boolean;
  /** A review replay: set by `review --replay`, never parsed from `run` arguments. */
  replay?: boolean;
  replayHead?: string;
  implementFromMain?: boolean;
  intervention?: string;
  /** The receiver's review ledger: an Implement run that ends ready hands its pull request over to the automatic review. */
  automaticReviewLedger?: string;
  /** The receiver's GitHub Actions run id and attempt, as passed; the lifecycle records them only when both are valid. */
  actionsRun?: { id: number; attempt: number };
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
      "--route-saved-state requires --issue and --repo with publication writers and cannot be combined with --recover-publication or --resume-checks",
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
    [
      "--automatic-review-ledger",
      (value) => (options.automaticReviewLedger = value),
    ],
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

// `--issue` implies `--implement-from-main`, which requires `--repo`; `--route-saved-state` and
// `--recover-publication` require `--issue` (`validateRouteFlagUsage`, `validateRunOptions`).
type AdmissionOptions =
  | (CliOptions & {
      issue: number;
      implementFromMain: true;
      repositoryPath: string;
    })
  | (CliOptions & {
      issue?: undefined;
      routeSavedState?: false | undefined;
      recoverPublication?: false | undefined;
      implementFromMain: true;
      repositoryPath: string;
    })
  | (CliOptions & {
      issue?: undefined;
      routeSavedState?: false | undefined;
      recoverPublication?: false | undefined;
      implementFromMain?: false | undefined;
    });

// `--review-pr` and `--implement-from-main` require `--repo`, so a run that reads a pull request or creates writers
// always has a repository path.
type ReviewOptions =
  | (CliOptions & { reviewPullRequest: number; repositoryPath: string })
  | (CliOptions & { implementFromMain: true; repositoryPath: string })
  | (CliOptions & {
      reviewPullRequest?: undefined;
      implementFromMain?: false | undefined;
    });

// The options of a run that `validateRunOptions` has accepted, in the terms of every stage that reads them. `runner`
// stays a `string` and `repositoryPath` stays optional unless a flag above requires it: `validateRunOptions` checks
// neither the runner name nor a sandcastle run's `--repo`. `makePhaseRunner` refuses an unknown runner and
// `SandcastlePhaseRunner` refuses a missing `--repo`, both before `runTask` starts.
export type RunOptions = AdmissionOptions & ReviewOptions;

// Throws unless the options are consistent; on return they are `RunOptions`.
export function validateRunOptions(
  options: CliOptions,
  { hasRequest }: { hasRequest: boolean },
): asserts options is RunOptions {
  if (!hasRequest) {
    if (options.task && options.issue !== undefined)
      throw new Error("--task and --issue cannot be combined");
    if (!options.task && options.issue === undefined)
      throw new Error("--task or --issue is required");
  }
  if (options.issue !== undefined && options.sourceIssue !== undefined)
    throw new Error(
      "--source-issue cannot be combined with --issue (direct execution supplies its own source issue)",
    );
  if (options.issue !== undefined) options.implementFromMain = true;
  if (
    options.recoverPublication &&
    (!options.implementFromMain ||
      !options.repositoryPath ||
      options.noWriters ||
      options.resumeChecks ||
      !Number.isSafeInteger(options.issue) ||
      options.issue! < 1)
  )
    throw new Error(
      "--recover-publication requires --issue and --repo with publication writers",
    );
  if (
    !Number.isInteger(options.deadlineMinutes) ||
    options.deadlineMinutes < 1 ||
    options.deadlineMinutes > 120
  ) {
    throw new Error("--deadline-minutes must be an integer from 1 to 120");
  }

  if (options.reviewPullRequest !== undefined) {
    if (
      !Number.isInteger(options.reviewPullRequest) ||
      options.reviewPullRequest < 1
    )
      throw new Error("--review-pr requires a pull request number");
    if (!options.repositoryPath) throw new Error("--review-pr requires --repo");
    if (options.noWriters)
      throw new Error(
        "--review-pr cannot be combined with --no-writers (the review publishes to the pull request)",
      );
    if (
      options.implementFromMain ||
      options.resumeChecks ||
      options.issue !== undefined
    ) {
      throw new Error(
        "--review-pr cannot be combined with --implement-from-main, --issue, or resume options",
      );
    }
  }
  if (
    options.implementFromMain &&
    (!options.repositoryPath || options.resumeChecks)
  ) {
    throw new Error(
      "--implement-from-main requires --repo and cannot be combined with resume options",
    );
  }
  if (
    options.implementFromMain &&
    !options.noWriters &&
    !Number.isInteger(options.issue)
  ) {
    throw new Error(
      "--implement-from-main requires --issue <number> (the report target), or --no-writers to skip all GitHub writes",
    );
  }
  if (
    !options.implementFromMain &&
    options.reviewPullRequest === undefined &&
    (options.issue !== undefined || options.noWriters)
  ) {
    throw new Error(
      "--issue and --no-writers apply only to --implement-from-main",
    );
  }
  if (options.branch && options.implementFromMain)
    throw new Error("--branch is not supported for implementation runs");
}
