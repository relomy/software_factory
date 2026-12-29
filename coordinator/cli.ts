#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openWriterSession } from "./writer-session.ts";
import type { ActiveWriterSession } from "./writer-session.ts";
import {
  createExploreGithub as productionExploreGithub,
  runExploreCommand,
} from "./explore.ts";
import { FixturePhaseRunner } from "./fixture-runner.ts";
import { defaultStateDirectory } from "./engine.ts";
import { openBlockersReader } from "./issue-blockers.ts";
import { issueFetcher } from "./issue-fetcher.ts";
import { trustPolicyOf, type TrustPolicy } from "./trusted-text.ts";
import type { CreatePullRequestReader } from "./review-admission.ts";
import { pullRequestReader } from "./review-replay-reader.ts";
import { repositorySlug } from "./host-git.ts";

import { runStatusCommand } from "./status.ts";
import { observeStatusProcess } from "./status-process.ts";
import { ABANDON_USAGE, runAbandonCommand } from "./abandon.ts";
import { PRUNE_USAGE, runPruneCommand } from "./prune.ts";
import {
  createActivityTracker as createProductionActivityTracker,
  createGhRunner,
  createGhTracker,
  createImplementationWriters,
} from "./gh.ts";
import {
  REVIEW_REFUSAL_EXIT_CODE,
  REVIEW_USAGE,
  ReviewRefusal,
} from "./review-request.ts";
import { runStorageDirectory } from "./run-storage-directory.ts";
import {
  parseOptions,
  validateRouteFlagUsage,
  type CliOptions,
} from "./cli-options.ts";
import type { Gh, MainDependencies } from "./cli-dependencies.ts";
import type { PhaseCorrelation } from "./execution-inputs.ts";
import {
  prepareReview,
  writeReviewRefusalSummary,
} from "./review-admission.ts";
import { runWithOptions } from "./cli/run-path.ts";
import { errorMessageText } from "./error-output.ts";
import {
  writeFallbackRunRecordOutput,
  writeRunRecordOutput,
} from "./actions-summary.ts";
import { requestFactsOf } from "./cli-request-facts.ts";
import { UPDATE_BRANCH_USAGE } from "./update-branch.ts";
import { runUpdateBranchCommand } from "./update-branch-command.ts";
import { fallbackRunRecord } from "./run-record.ts";
import { readRequestedAt, startRunTiming } from "./run-timing.ts";

// The checkout refresh's session (`scripts/factory-checkout-refresh.ts`), the only caller: the App token's permissions
// are Contents read only. It is not a coordinator command, so `main` and the forwarded receiver can never select it.
// `args` are `--repo <checkout>` and the three `--writer-app-*` flags.
export function openRefreshSession(
  args: string[],
  {
    gh,
    fetch = globalThis.fetch,
  }: Required<Pick<MainDependencies, "gh">> & Pick<MainDependencies, "fetch">,
) {
  return openWriterSession(["--unattended", ...args], {
    gh,
    fetch,
    refresh: true,
    stateDirectory: defaultStateDirectory(),
  });
}

// What `review --replay` reads the pull request through: the session's own runner, and a reader that exposes the
// tracker's one read method, so no write can be reached.
export const replayPullRequestReader =
  (
    session: Pick<ActiveWriterSession, "gh" | "secrets">,
    trust: () => Promise<TrustPolicy>,
  ): CreatePullRequestReader =>
  async ({ repositoryPath }) =>
    pullRequestReader(
      createGhTracker({
        repo: repositorySlug(repositoryPath),
        gh: session.gh,
        secrets: session.secrets,
        trust: await trust(),
      }),
    );

// Who a session trusts besides owners and collaborators: the App's own login in github-app mode. A replay under any
// other session trusts `<FACTORY_APP_SLUG>[bot]` instead, so an operator's plain gh login can replay factory pull
// requests without the App key. That is safe because the trusted-text check still needs the author's type to be `Bot`
// with an exact login match, a `<slug>[bot]` Bot login belongs only to that App, and a replay writes nothing.
export async function sessionTrust(
  session: {
    mode: string;
    identity?: () => Promise<{ mode: string; login?: string | null }>;
  },
  facts: { replay: boolean; env: Record<string, string | undefined> },
): Promise<TrustPolicy> {
  if (session.mode === "github-app" && session.identity)
    return trustPolicyOf(await session.identity());
  const slug = facts.env.FACTORY_APP_SLUG;
  return facts.replay && slug ? { appLogin: `${slug}[bot]` } : {};
}

// The runner of a `main` that was given none: the host entry passes the production runner, and a command that never
// reaches GitHub never calls this one.
const noGh: Gh = () =>
  Promise.reject(new Error("No gh runner was injected into main"));

// Resolves to the process exit code. `createWriters` and `createPhaseRunner` are the injectable seams
// (GitHub writers and the phase runner); the defaults are the production adapters.
// Workflow fixtures may pin `coordinatorIdentity`; omission retains the engine's real checkout capture.
export async function main(
  args: string[],
  {
    createWriters = createImplementationWriters,
    createPhaseRunner: injectedPhaseRunner,
    createExploreGithub = productionExploreGithub,
    createActivityTracker = createProductionActivityTracker,
    createPullRequestReader: injectedPullRequestReader,
    gh = noGh,
    fetchIssue: injectedFetchIssue,
    fetchOpenBlockers: injectedFetchOpenBlockers,
    reportProcessLifecycle = false,
    observeProcess = observeStatusProcess,
    coordinatorIdentity,
    fetch = globalThis.fetch,
    wait,
    env = process.env,
    writeRunRecord = writeRunRecordOutput,
    timing = startRunTiming(),
  }: MainDependencies = {},
) {
  let routedOptions: CliOptions | undefined;
  const session = await openWriterSession(args, {
    gh,
    fetch,
    wait,
    stateDirectory: defaultStateDirectory(),
    preflight: ([command, ...commandArgs]: string[]) => {
      if (command !== "run" || !commandArgs.includes("--route-saved-state"))
        return;
      routedOptions = parseOptions(commandArgs);
      validateRouteFlagUsage(routedOptions);
    },
  });
  args = session.args;
  const hostAccess = session.gitAccess;
  // Parsed only for a run a label event may have requested: the facts read the checkout's origin.
  if (env.LABEL_EVENT_ID)
    timing.requestedAt = await readRequestedAt(
      env.LABEL_EVENT_ID,
      requestFactsOf(args),
      session.gh,
    );
  const createPhaseRunner: NonNullable<MainDependencies["createPhaseRunner"]> =
    injectedPhaseRunner ??
    ((options, task, directory, checks, setup, correlation) =>
      makePhaseRunner(
        options,
        task,
        directory,
        checks,
        setup,
        correlation,
        session.secrets,
      ));
  // Every GitHub factory takes the run's writer session and nothing else writer-related. A `none` session writes
  // nothing, so no run that reaches a factory holds one.
  const withSession =
    <Options extends { session: ActiveWriterSession }, Result>(
      factory: (options: Options) => Result,
    ) =>
    (options: Omit<Options, "session">): Result => {
      switch (session.mode) {
        case "none":
          throw new Error("A --no-writers run holds no writer to write with");
        case "github-app":
        case "explicit-credential":
        case "gh-fallback":
          return factory({ ...options, session } as Options);
        default: {
          const unhandled: never = session;
          throw new Error(
            `Unhandled writer session: ${JSON.stringify(unhandled)}`,
          );
        }
      }
    };
  // The App session's guarded runner always reads the issue, replacing an injected fetch; otherwise an injected fetch
  // stands in for the session's runner.
  // Only the App's own login is trusted by identity; no other mode needs the identity read.
  const replay = args[0] === "review" && args.includes("--replay");
  const trust = () => sessionTrust(session, { replay, env });
  const issueReader = (operation: "read issue" | "read source issue") => {
    switch (session.mode) {
      case "github-app":
        return issueFetcher(session.gh, {
          trust,
          operation,
          images: { fetch },
        });
      case "explicit-credential":
      case "gh-fallback":
      case "none":
        // `injectedFetchIssue` is a test hook: production never injects it, so the issue is read through the
        // session's runner and the trusted-text guard applies.
        return (
          injectedFetchIssue ??
          issueFetcher(session.gh, { trust, operation, images: { fetch } })
        );
      default: {
        const unhandled: never = session;
        throw new Error(
          `Unhandled writer session: ${JSON.stringify(unhandled)}`,
        );
      }
    }
  };
  const fetchIssue = issueReader("read issue");
  // Review admission alone reads under its own label: only its 404 leaves the session open (`isMissingIssueRead`).
  const fetchSourceIssue = issueReader("read source issue");
  // An injected reader wins. Tests that inject `fetchIssue` without a gh runner have no GitHub to read blockers
  // from, so they get none; production never injects `fetchIssue` and reads blockers through the session's runner.
  const fetchOpenBlockers =
    injectedFetchOpenBlockers ??
    (session.mode !== "github-app" && injectedFetchIssue
      ? async () => []
      : openBlockersReader(session.gh));
  const bound = {
    createWriters: withSession(createWriters),
    createActivityTracker: withSession(createActivityTracker),
    createExploreGithub: withSession(createExploreGithub),
  };
  if (args[0] === "status")
    return runStatusCommand(args.slice(1), { observeProcess });
  if (args[0] === "abandon") return runAbandonCommand(args.slice(1));
  if (args[0] === "prune") return runPruneCommand(args.slice(1));
  if (args[0] === "explore")
    return runExploreCommand(args.slice(1), {
      createPhaseRunner,
      createExploreGithub: bound.createExploreGithub,
      hostAccess,
      writeRunRecord,
      timing,
    });
  if (args[0] === "review") {
    let prepared;
    try {
      prepared = await prepareReview(args.slice(1), {
        createWriters: bound.createWriters,
        // A replay reads the pull request through the session's runner and holds no writer: the reader exposes the
        // tracker's one read method, so no write can be reached.
        createPullRequestReader:
          injectedPullRequestReader ?? replayPullRequestReader(session, trust),
        trust,
        fetchIssue: fetchSourceIssue,
      });
    } catch (error) {
      if (!(error instanceof ReviewRefusal)) throw error;
      console.error(error.message);
      await writeReviewRefusalSummary(error);
      return REVIEW_REFUSAL_EXIT_CODE;
    }
    return runWithOptions(prepared.options, prepared.request, {
      createWriters: bound.createWriters,
      createPhaseRunner,
      createActivityTracker: bound.createActivityTracker,
      coordinatorIdentity,
      fetchIssue,
      fetchOpenBlockers,
      reportProcessLifecycle,
      hostAccess,
      writeRunRecord,
      timing,
    });
  }
  if (args[0] === "update-branch")
    return runUpdateBranchCommand(args.slice(1), {
      session,
      createWriters: bound.createWriters,
      createPhaseRunner,
      writeRunRecord,
      createActivityTracker: bound.createActivityTracker,
    });
  if (args[0] !== "run") {
    throw new Error(
      `Usage: node coordinator/cli.ts run --task <task.json> [options] | ${commandUsage(REVIEW_USAGE)} | ${commandUsage(UPDATE_BRANCH_USAGE)} | explore --repo <checkout> --issue <number> [--provider codex|claude --model <model>] [--codex-home <auth directory>] [--claude-token-file <private file>] [options] | ${commandUsage(ABANDON_USAGE)} | ${commandUsage(PRUNE_USAGE)} | explore publish --repo <checkout> --issue <number> --run-id <saved run> [--state-dir <path>]`,
    );
  }
  return runWithOptions(
    routedOptions ?? parseOptions(args.slice(1)),
    undefined,
    {
      createWriters: bound.createWriters,
      createPhaseRunner,
      createActivityTracker: bound.createActivityTracker,
      coordinatorIdentity,
      fetchIssue,
      fetchOpenBlockers,
      reportProcessLifecycle,
      hostAccess,
      writeRunRecord,
      timing,
    },
  );
}

const commandUsage = (usage: string) =>
  usage.replace("Usage: node coordinator/cli.ts ", "");

export async function makePhaseRunner(
  options: CliOptions & { exploration?: boolean; runRepository?: unknown },
  task: { id: string; request?: unknown; input: { head?: string } },
  stateDirectory: string,
  checks: unknown,
  setup: unknown[],
  correlation: PhaseCorrelation = {},
  secrets?: () => readonly string[],
) {
  if (options.runner === "fixture") return new FixturePhaseRunner();
  if (options.runner !== "sandcastle")
    throw new Error(`Unknown runner: ${options.runner}`);
  const { sandcastleRunner } = await import("./browser-review-runner.ts");
  return sandcastleRunner(options, stateDirectory, {
    task,
    diffBase: correlation.diffBase,
    repositoryPath: options.repositoryPath,
    branch: options.branch,
    model: options.model,
    modelSelection: options.modelSelection,
    checksOnly: correlation.checksOnly,
    codexHome: options.codexHome,
    claudeTokenFile: options.claudeTokenFile,
    checks: checks as string[],
    setup,
    secrets,
    runId: correlation.runId,
    exploration: options.exploration,
    runRepository: options.runRepository,
    recordTaskWorkspace: correlation.recordTaskWorkspace,
    diagnosticsDirectory: resolve(stateDirectory, "diagnostics", task.id),
    cacheDirectory: resolve(stateDirectory, "cache", task.id),
    runtimeDirectory: runStorageDirectory({
      stateDirectory,
      taskId: task.id,
      runId: correlation.runId,
      retry: correlation.retry,
    }),
    deadlineMinutes: options.deadlineMinutes,
  });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const timing = startRunTiming();
  const fallback = (exitCode: number, error?: unknown) =>
    fallbackRunRecord(requestFactsOf(args), exitCode, error, {
      ...timing,
      endedAt: new Date().toISOString(),
    });
  // Whether the engine wrote the run's record: when it did not, the run ended before it saved one.
  let recordWritten = false;
  main(args, {
    reportProcessLifecycle: true,
    gh: createGhRunner(),
    timing,
    writeRunRecord: async (record) => {
      recordWritten = (await writeRunRecordOutput(record)) || recordWritten;
    },
  }).then(
    async (exitCode) => {
      if (exitCode !== undefined) process.exitCode = exitCode;
      await writeFallbackRunRecordOutput(() => fallback(exitCode ?? 0), {
        recordWritten,
      });
    },
    async (error) => {
      console.error(errorMessageText(error));
      process.exitCode = 1;
      await writeFallbackRunRecordOutput(() => fallback(1, error), {
        recordWritten,
      });
    },
  );
}
