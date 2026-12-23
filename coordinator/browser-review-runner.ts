// The Sandcastle runner of an opted-in review: the review phase runs its agent in a review-only sandbox that has the
// browser grant. Every other phase, and every other run, uses `SandcastlePhaseRunner` unchanged. Missing browser
// tooling stops an opted-in run before its first phase. A provisioned browser that cannot start costs the review its
// evidence, not the phase: the reviewer then runs in the model sandbox, without the grant, and is told the primary error.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  type GrantableOptions,
  grantBrowser,
  sandcastleSupportsGrant,
} from "./browser-review-runner/browser-grant.ts";
import {
  type PhaseContext,
  type RunnerArguments,
  type Sandbox,
  type SandcastleRunner,
} from "./browser-review-runner/browser-review-base.ts";
import { beforeNoteFor } from "./before-reasons.ts";
import type { ReviewBase } from "./task-sandboxes.ts";
import {
  type BeforeServer,
  noBrowserNotice,
  readyGuidance,
  unavailableGuidance,
} from "./browser-review-runner/browser-guidance.ts";
import {
  countScreenshots,
  createScreenshotDirectory,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOTS,
} from "./browser-review-runner/browser-screenshots.ts";
import {
  type BaseServer,
  serveBase,
} from "./browser-review-runner/browser-base.ts";
import {
  type BrowserStartup,
  probeBrowserStartup,
} from "./browser-review-runner/browser-startup.ts";
import {
  browserValidationTarget,
  type BrowserTarget,
} from "./browser-review-runner/browser-targets.ts";
import {
  locateBrowserTools,
  provisionRepositoryChromium,
  repositoryPlaywright as readRepositoryPlaywright,
  type RepositoryPlaywright,
  type BrowserTools,
} from "./browser-tools.ts";
import { errorMessageText } from "./error-output.ts";
import { createVisualRecheck } from "./browser-review-runner/visual-recheck.ts";
import {
  retainSets,
  type ScreenshotSet,
} from "./browser-review-runner/visual-retakes.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import type { ExtraCorrection } from "./run-task-types.ts";
import type { ReviewResult } from "./phase-result.ts";
import {
  type CorrectionTurn,
  visualEvidenceRequirement,
  type VisualEvidenceRequirement,
} from "./browser-review-runner/visual-evidence.ts";

export type { SandcastleRunner };
// The grant's guards are named factory code (ADR 0014), so their tests reach them here, not through the split folder.
export {
  CHROMIUM_RENDEZVOUS_PREFIX,
  grantBrowser,
  machServiceGrant,
  sandcastleSupportsGrant,
} from "./browser-review-runner/browser-grant.ts";
export { serveBase } from "./browser-review-runner/browser-base.ts";
export { probeBrowserStartup } from "./browser-review-runner/browser-startup.ts";
export { browserValidationTarget, visualEvidenceRequirement };
export {
  completesRetake,
  requiredNames,
  retakeOwed,
} from "./browser-review-runner/visual-retakes.ts";

// The review comment's note when the screenshots could not be retaken after a fix that changed the UI.
const UNCHECKED_FIX_NOTE =
  "**Fix not checked visually.** The fix commits changed UI paths, and the screenshots could not be retaken at the final head, so the published screenshots predate the fix.";

// What the review comment opens with about the screenshots: the unmet requirement, then an unchecked fix.
function screenshotNotes(unmet: string | undefined, uncheckedFix: boolean) {
  const notes: string[] = [];
  if (unmet) notes.push(unmet);
  if (uncheckedFix) notes.push(UNCHECKED_FIX_NOTE);
  return notes.length > 0 ? notes.join("\n\n") : undefined;
}

const STARTUP_TIMEOUT_MS = 60_000;
const BASE_SERVER_DEADLINE_MS = 60_000;

interface BrowserReviewSettings {
  stateDirectory: string;
  target: BrowserTarget;
  tools: BrowserTools;
  startupTimeoutMs: number;
  baseServerDeadlineMs: number;
  // What the task worktree declares of Playwright, or nothing when it declares none directly. Installs the Chromium of
  // the version its lockfile resolves when that can be read.
  repositoryPlaywright: (
    tools: BrowserTools,
    task: { worktreePath?: string; signal?: AbortSignal },
  ) => Promise<RepositoryPlaywright | undefined>;
}

// What the review runner reads of the source git guard (`source-git-guard.ts`).
interface SourceGitGuard {
  around<Result>(
    work: () => Promise<Result>,
    options: {
      onInformational?: (lines: string[]) => unknown;
      ownsBaseBranch?: boolean;
    },
  ): Promise<Result>;
}

// What the review sandbox's work settles to: the startup that failed, or the review that ran.
type ReviewOutcome =
  | { startup: Extract<BrowserStartup, { ready: false }>; review?: undefined }
  | { review: unknown; startup?: undefined };

// Only a `reviewed` result owes screenshots: a `blocked` or `question` result is the reviewer's to give, and goes to a
// human as it is. Takes the model's result or the phase's, and nothing for a review that failed.
const isReviewed = (result: unknown) =>
  (result as ReviewResult | undefined)?.result === "reviewed";

// Sends a `reviewed` result that still owes screenshots back once, and tells `record` what became of the turn. The
// sandbox is still open and nothing is retained yet, so this counts what retention would keep.
const screenshotCorrection =
  (
    evidence: VisualEvidenceRequirement,
    directory: string,
    record: (correctionTurn: CorrectionTurn) => void,
    // Called once the turn that took the screenshots has ended, whatever its result.
    turnEnded: () => Promise<void>,
  ): ExtraCorrection =>
  async (output) => {
    await turnEnded();
    if (!isReviewed(output)) return undefined;
    const asked = evidence.correction(
      await countScreenshots(directory),
      directory,
    );
    if (!asked) return undefined;
    record("spent");
    return { ...asked, onUnusableReply: () => record("unusable-reply") };
  };

class BrowserReviewRunner extends SandcastlePhaseRunner {
  private settings: BrowserReviewSettings;
  // Set while the agent has the review sandbox: the runner's own git reads stay on the model sandbox.
  private modelSandbox: Sandbox | undefined;

  constructor(
    runnerArguments: RunnerArguments,
    settings: BrowserReviewSettings,
  ) {
    super(runnerArguments);
    this.settings = settings;
  }

  override exec(command: string, sandbox?: Sandbox) {
    return super.exec(command, sandbox ?? this.modelSandbox ?? this.sandbox);
  }

  override async runAgentPhase(phase: string, context: PhaseContext) {
    // The browser is review-only (ADR 0014), so the implementer is told not to claim screenshots it cannot take.
    if (phase === "implementation") {
      const implementation: PhaseContext = {
        ...context,
        noBrowserNotice: await noBrowserNotice(),
      };
      return super.runAgentPhase(phase, implementation);
    }
    if (phase !== "review") return super.runAgentPhase(phase, context);
    // The implement review's standards session runs before the screenshots, so it is told they come later.
    context = { ...context, screenshotsLater: true };
    const { tools } = this.settings;
    const { taskSandboxes } = this;
    if (!taskSandboxes) throw new Error("The review runner has no open task");
    // On the host and before any sandbox, from the task worktree the review sandbox runs, so a version the head moved
    // to has its Chromium in the shared path.
    const repository = await this.settings.repositoryPlaywright(tools, {
      worktreePath: taskSandboxes.worktreePath,
      signal: context.signal,
    });
    const screenshots = await createScreenshotDirectory(this.runtimeDirectory);
    const evidence = visualEvidenceRequirement(
      this.settings.target,
      await this.changedPaths(context),
    );
    const guidanceFor = (before: BeforeServer | undefined) =>
      readyGuidance({
        before,
        visualEvidenceNotice: evidence.notice(),
        playwrightVersion: tools.version,
        playwrightModule: tools.playwrightModule,
        fixture: this.settings.target.fixture,
        serverCommand: this.settings.target.serverCommand,
        screenshotDirectory: screenshots,
        maxScreenshots: String(MAX_SCREENSHOTS),
        maxScreenshotMegabytes: String(MAX_SCREENSHOT_BYTES / 1024 / 1024),
      });
    // "Before" screenshots are best effort for each browser review, from the base the reviewer's own diff uses.
    const base = { revision: (context.reviewBase ?? context.startingCommit)! };
    let beforeNote: string | undefined;
    let beforeDetail: string | undefined;
    const guard: SourceGitGuard = await this.sourceGitGuard();
    let reviewed = false;
    let correctionTurn: CorrectionTurn = "unspent";
    let outcome: ReviewOutcome | undefined;
    // The sandbox checkout's HEAD when the screenshots were taken: the reviewer may commit fixes afterwards.
    let screenshotCommit: string | undefined;
    // Set once the fix turn is about to start: the commit above is then settled, and the end of the review is no mark.
    let fixStarted = false;
    // The complete sets taken again after a fix, oldest first, and whether a fix could not be checked in one.
    const retakes: ScreenshotSet[] = [];
    let uncheckedFix = false;
    // The runner opens the model sandbox with the `dotnet` shim and its Git first on PATH, and Seatbelt takes a
    // sandbox's PATH from the host's when it opens: the reviewer must run the same toolchain.
    const hostPath = process.env.PATH;
    process.env.PATH = `${this.sandboxToolPath}:${hostPath ?? ""}`;
    try {
      // Opening the sandbox runs the head's setup, so the guard covers the sandbox's whole life.
      outcome = await guard.around(
        () =>
          taskSandboxes.withReviewSandbox(
            (options: GrantableOptions) => grantBrowser(options, tools),
            async (
              sandbox: Sandbox,
              baseWorktree?: ReviewBase,
            ): Promise<ReviewOutcome> => {
              const startup = await probeBrowserStartup(sandbox, tools, {
                timeoutMs: this.settings.startupTimeoutMs,
                signal: context.signal,
                repositoryPlaywright: repository !== undefined,
                repositoryVersion: repository?.version,
                repositoryDirectory: repository?.directory,
              });
              if (!startup.ready) return { startup };
              reviewed = true;
              let served: BaseServer | undefined;
              if (baseWorktree && "path" in baseWorktree)
                served = await serveBase(sandbox, {
                  directory: baseWorktree.path,
                  serverCommand: this.settings.target.serverCommand,
                  // What is left of the base's total cap bounds the start.
                  deadlineMs: Math.min(
                    this.settings.baseServerDeadlineMs,
                    baseWorktree.remainingMs(),
                  ),
                  signal: context.signal,
                  tag: baseWorktree.tag,
                  stop: baseWorktree.stop,
                });
              else served = baseWorktree;
              if (served && "reason" in served) {
                beforeNote = beforeNoteFor(served.reason);
                beforeDetail = served.detail;
              }
              const headOf = async () =>
                (await this.exec("git rev-parse HEAD", sandbox)).stdout.trim();
              const visualRecheck = createVisualRecheck({
                exec: (command) => this.exec(command, sandbox),
                runtimeDirectory: this.runtimeDirectory,
                uiPaths: this.settings.target.uiPaths,
                screenshots,
                retakes,
                headOf,
                commit: () => screenshotCommit,
                beforeFix: async () => {
                  screenshotCommit = await headOf().catch(
                    () => screenshotCommit,
                  );
                  fixStarted = true;
                },
                unchecked: () => (uncheckedFix = true),
              });
              try {
                return {
                  review: await this.reviewIn(sandbox, {
                    ...context,
                    visualRecheck,
                    browserValidation: await guidanceFor(served),
                    extraCorrection: screenshotCorrection(
                      evidence,
                      screenshots,
                      (turn) => (correctionTurn = turn),
                      // The check turn takes the screenshots, and this runs right after it, before the findings turn
                      // where the reviewer may commit fixes.
                      async () => {
                        screenshotCommit = await headOf();
                      },
                    ),
                  }),
                };
              } finally {
                // A turn that asked for screenshots again adds a later batch, and a review that failed or never got
                // that far has no mark: the sandbox's HEAD when it ends is the latest the screenshots can be at. Once a fix
                // turn has started, the mark is the head it started from: the fix commits come after the screenshots.
                if (
                  !fixStarted &&
                  (screenshotCommit === undefined ||
                    correctionTurn !== "unspent")
                )
                  screenshotCommit = await headOf().catch(
                    () => screenshotCommit,
                  );
              }
            },
            { reviewSignal: context.signal, base },
          ),
        { onInformational: context.recordSourceGitNotes, ownsBaseBranch: true },
      );
    } catch (error) {
      // The only setup run after the model sandbox's, so it may be on a later head than the run started from.
      const { setupFailure } = error as { setupFailure?: { commit?: string } };
      if (setupFailure) setupFailure.commit = context.currentHead;
      throw error;
    } finally {
      process.env.PATH = hostPath;
      // Once the sandbox has closed; a review that failed keeps the screenshots it got to.
      if (reviewed)
        await this.recordScreenshots(context, {
          playwright: tools.version,
          directory: screenshots,
          evidence,
          correctionTurn,
          result: outcome?.review,
          codeCommit: screenshotCommit,
          retakes,
          uncheckedFix,
          beforeNote,
          beforeDetail,
        });
    }
    // Not a gap the review can carry: it would report browser checks it could not run as unconfirmed.
    if (outcome.startup?.repository)
      throw new Error(
        repository?.version
          ? `Browser environment error: ${this.settings.target.repository} uses Playwright ${repository.version}, the factory's browser tooling pins ${tools.version}, and Chromium did not start in the review sandbox, launched first through the factory's Playwright and then through the repository's own playwright package: ${outcome.startup.error}`
          : `Browser environment error: ${this.settings.target.repository} declares playwright as a dependency, but its version could not be read because the lockfile format of ${repository?.lockfile ?? "the repository (it has no lockfile the factory reads)"} is not one the factory can read, so Chromium was launched through the factory's Playwright ${tools.version} and did not start in the review sandbox: ${outcome.startup.error}`,
      );
    if (outcome.startup)
      return this.reviewWithoutBrowser(context, outcome.startup, evidence);
    return outcome.review;
  }

  // What the reviewer's own `git diff {{baseCommit}}...HEAD` covers. Without rename detection a moved file is listed
  // under both paths, and `-z` keeps each name as it is rather than quoted. A failed listing fails the review: it is
  // not a change that requires no screenshots.
  private async changedPaths(context: PhaseContext) {
    const base = context.reviewBase ?? context.startingCommit;
    const command = `git diff --name-only --no-renames -z ${base}...HEAD`;
    try {
      const { stdout } = await this.exec(command);
      return stdout.split("\0").filter(Boolean);
    } catch (error) {
      throw new Error(
        `Cannot tell whether screenshots are required: \`${command}\` failed: ${errorMessageText(error)}`,
        { cause: error },
      );
    }
  }

  private async recordScreenshots(
    context: PhaseContext,
    {
      playwright,
      directory,
      evidence,
      correctionTurn,
      result,
      codeCommit,
      retakes,
      uncheckedFix,
      beforeNote,
      beforeDetail,
    }: {
      playwright: string;
      directory: string;
      evidence: VisualEvidenceRequirement;
      correctionTurn: CorrectionTurn;
      result: unknown;
      codeCommit: string | undefined;
      retakes: readonly ScreenshotSet[];
      uncheckedFix: boolean;
      beforeNote: string | undefined;
      beforeDetail: string | undefined;
    },
  ) {
    const destination = join(
      this.settings.stateDirectory,
      "evidence",
      this.task.id,
      "screenshots",
      `review-attempt-${String(context.phaseAttempt ?? 1).padStart(3, "0")}-${randomUUID()}`,
    );
    const { retained, rejected, published, earlier } = await retainSets({
      directory,
      codeCommit,
      retakes,
      destination,
      stateDirectory: this.settings.stateDirectory,
    });
    const unmetNote = isReviewed(result)
      ? screenshotNotes(
          evidence.unmetNote(retained.length, correctionTurn),
          uncheckedFix,
        )
      : undefined;
    await context.captureEvidence?.({
      browserValidation: {
        status: "ready",
        repository: this.settings.target.repository,
        playwright,
        // Unknown when the sandbox could not say: the screenshots are kept but cannot be linked to a commit.
        ...(published ? { codeCommit: published } : {}),
        ...(earlier.length > 0 ? { earlierSets: earlier } : {}),
        screenshots: retained.map(({ name, path, bytes }) => ({
          name,
          path: relative(this.settings.stateDirectory, path),
          bytes,
        })),
        rejected,
        ...(unmetNote ? { unmetNote } : {}),
        ...(beforeNote ? { beforeNote } : {}),
        // What the base printed, for the operator: it stays in the run's evidence, which publication does not read.
        ...(beforeDetail ? { beforeDetail } : {}),
      },
    });
  }

  // The base runner runs the agent, and probes its environment, in `this.sandbox`.
  private async reviewIn(sandbox: Sandbox, context: PhaseContext) {
    const model = this.sandbox;
    this.modelSandbox = model;
    this.sandbox = sandbox;
    try {
      return await super.runAgentPhase("review", context);
    } finally {
      this.modelSandbox = undefined;
      // A close during the review has already dropped the runner's sandbox.
      if (this.sandbox === sandbox) this.sandbox = model;
    }
  }

  private async reviewWithoutBrowser(
    context: PhaseContext,
    { error, output }: { error: string; output?: string },
    evidence: VisualEvidenceRequirement,
  ) {
    // On stderr too, so an operator watching the run sees the gap before the report is read.
    console.error(`Browser validation unavailable: ${error}`);
    let diagnostic: string | undefined;
    if (output !== undefined) {
      diagnostic = `${this.task.id}-review-${context.phaseAttempt ?? 1}-browser-startup.log`;
      await this.writeDiagnostic(diagnostic, output);
    }
    const unavailable: PhaseContext = {
      ...context,
      // No browser, so no screenshots come after the standards session.
      screenshotsLater: false,
      browserValidation: await unavailableGuidance(error),
    };
    let result: unknown;
    try {
      result = await super.runAgentPhase("review", unavailable);
      return result;
    } finally {
      // After the review, because only its result says whether screenshots are owed. A failed review keeps the record.
      // No browser, so no screenshots and nothing to send back.
      const unmetNote = isReviewed(result)
        ? evidence.unmetNote(0, "unspent")
        : undefined;
      await context.captureEvidence?.({
        browserValidation: {
          status: "unavailable",
          repository: this.settings.target.repository,
          error,
          ...(diagnostic ? { diagnostic } : {}),
          ...(unmetNote ? { unmetNote } : {}),
        },
      });
    }
  }
}

export function sandcastleRunner(
  options: { repositoryPath?: string },
  stateDirectory: string,
  runnerArguments: RunnerArguments,
  {
    locateTools = locateBrowserTools,
    supportsGrant = sandcastleSupportsGrant,
    startupTimeoutMs = STARTUP_TIMEOUT_MS,
    baseServerDeadlineMs = BASE_SERVER_DEADLINE_MS,
    repositoryPlaywright = async (
      tools: BrowserTools,
      { worktreePath, signal }: { worktreePath?: string; signal?: AbortSignal },
    ) => {
      const declared = worktreePath
        ? readRepositoryPlaywright(worktreePath)
        : undefined;
      if (declared?.version)
        await provisionRepositoryChromium(
          tools,
          declared.version,
          undefined,
          signal,
        );
      return declared;
    },
  }: {
    locateTools?: () => BrowserTools;
    supportsGrant?: () => boolean;
    startupTimeoutMs?: number;
    baseServerDeadlineMs?: number;
    repositoryPlaywright?: BrowserReviewSettings["repositoryPlaywright"];
  } = {},
): SandcastleRunner {
  // Explore, and a publication recovery, which only runs checks, never reach a review.
  const target =
    runnerArguments.exploration || runnerArguments.checksOnly
      ? undefined
      : browserValidationTarget(options);
  // The base class itself, so a run that is not opted in behaves exactly as without browser validation.
  if (!target) return new SandcastlePhaseRunner(runnerArguments);
  // Not a gap the review can carry: this is the factory's own install, and its operator has to repair it.
  if (!supportsGrant())
    throw new Error(
      `${target.repository} is on the browser validation allowlist, but the installed @ai-hero/sandcastle does not support the \`machServices\` option (0.15.0 or later). Run \`npm run setup\` in the coordinator checkout to install the pinned version, then request the run again.`,
    );
  // Looked up now, so a host that cannot run the review does not first spend implementation and checks.
  let tools: BrowserTools;
  try {
    tools = locateTools();
  } catch (error) {
    // The tooling is per user, and the operator's home is not the factory user's.
    throw new Error(
      `${target.repository} is on the browser validation allowlist, but the browser tooling check under the home directory ${homedir()} failed: ${errorMessageText(error)}`,
      { cause: error },
    );
  }
  return new BrowserReviewRunner(runnerArguments, {
    stateDirectory: resolve(stateDirectory),
    target,
    tools,
    startupTimeoutMs,
    baseServerDeadlineMs,
    repositoryPlaywright,
  });
}
