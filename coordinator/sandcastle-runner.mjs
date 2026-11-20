import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  writeFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, dirname } from "node:path";
import {
  appendPrivate,
  ensurePrivateDirectory,
  makeTreePrivate,
  writePrivate,
} from "./private-files.mjs";
import {
  codex,
  claudeCode,
  createWorktree,
  findClaudeSessionOnHost,
  findCodexSessionOnHost,
} from "@ai-hero/sandcastle";
import { InvalidResultError } from "./invalid-result-error.mjs";
import {
  resolveModelSelection,
  assertModelSelection,
} from "./model-selection.mjs";
import { openSourceGitGuard } from "./source-git-guard.mjs";
import {
  describeSandboxHooks,
  provisionSandboxHooks,
} from "./sandbox-hooks.mjs";
import { ensureSandcastleIgnore } from "./sandcastle-ignore.mjs";
import { openTaskSandboxes } from "./task-sandboxes.mjs";
import { setupFinding } from "./sandbox-setup.mjs";
import {
  buildPhasePrompt,
  capturePromptEvidence,
  unavailablePromptEvidence,
} from "./prompts.mjs";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { homedir } from "node:os";

import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.mjs";
import { hostGitPassthroughStderr } from "./host-git.mjs";
import { resultShapeError } from "./result-shape.mjs";
import { reopenRunRepository, containsPath } from "./run-repository.mjs";
import { realpathSync, existsSync, constants } from "node:fs";
import { closeExecution } from "./execution-cleanup.mjs";

const DISALLOWED_PROVIDER_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB",
];
const PHASE_TIMEOUT_SECONDS = 600;
// One limit for every setup and check command, so a repo cannot tune it per command.
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const PARTIAL_OUTPUT_LIMIT = 64 * 1024;
const MODEL_ERROR_OUTPUT_LIMIT = 4000;

function streamErrorText(event) {
  if (event?.type !== "raw" || typeof event.line !== "string") return null;
  const line = event.line;
  try {
    const parsed = JSON.parse(line);
    if (parsed?.type === "error" || parsed?.type === "turn.failed") {
      const message =
        (typeof parsed.error === "string" && parsed.error) ||
        parsed.error?.message ||
        parsed.error?.data?.message ||
        parsed.message;
      return typeof message === "string" && message ? message : line;
    }
    return null;
  } catch {
    return line;
  }
}

function appendBounded(current, value) {
  return (current + value).slice(-MODEL_ERROR_OUTPUT_LIMIT);
}
// The one follow-up a phase gets when the model's turn had no <factory-result> block. Sandcastle resumes the
// model's own session with it, so the model keeps its context; a second Sandcastle iteration would start fresh.
const CONTINUATION_PROMPT =
  "You ended without a <factory-result>. Finish the task and emit exactly one <factory-result> block.";

// Parser errors can quote arbitrary output, and unsupported result values are model text.
// Keep exact errors in evidence; only bounded validation feedback reaches the repair instruction.
function invalidResultPrompt(read) {
  let feedback = read.error;
  if (read.cause) {
    feedback =
      read.error.match(
        /^Unexpected non-whitespace character after JSON at position [0-9]+/
      )?.[0] ?? "The block content is not valid JSON";
  } else if (feedback.startsWith("Unsupported ")) {
    feedback =
      "Unsupported phase result; use a result value allowed by the phase instructions";
  }
  return String.raw`A <factory-result> block was present but could not be used: ${feedback}. Emit exactly one corrected <factory-result> block, with no other change to the task.
Do not repeat the review or other task work, make new changes, or replace your report with the example. Preserve the report content, findings, verdict, questions, choices and any required prBody.
The summary field is a JSON string key, not an XML element: do not emit a </summary> tag. Inside the envelope, the complete JSON object must be followed immediately by </factory-result> apart from whitespace; no extra braces, tags or prose belong there.
Construct the entire result object with JSON.stringify or an available equivalent (including multiline prose and required PR fields), validate that exact serialization with JSON.parse or an equivalent, then return it unchanged between the envelope tags. Use the phase instructions for required fields and allowed result values.
Complete valid review envelope example (illustrative content only):
<factory-result>{"result":"reviewed","summary":"Spec: checked. Correctness: checked. Standards: checked. Simplification: checked.","prBody":"## Summary\nDescribe the change.\n\n## Evidence\nDescribe verification.\n\n## Merge Danger\nDescribe risk."}</factory-result>`;
}

export class SandcastlePhaseRunner {
  // This runner calls `context.readyForFirstTurn` once its own pre-work (workspace, API-key preflight, sandbox probe)
  // has passed and before the first turn, so the coordinator accepts an execution only then.
  reportsReadiness = true;

  constructor({
    task,
    repositoryPath,
    branch,
    model,
    modelSelection,
    checksOnly = false,
    codexHome,
    claudeTokenFile,
    checks,
    setup = [],
    diagnosticsDirectory,
    runId,
    cacheDirectory,
    runtimeDirectory,
    deadlineMinutes = 15,
    exploration = false,
    runRepository,
    recordTaskWorkspace,
    createWorktreeImpl = createWorktree,
    resolveGitTool = resolveCommandLineToolsGit,
    sandboxProvider = seatbelt,
    requiresTerminationConfirmation = () => false,
  }) {
    if (typeof task.request !== "string" || task.request.trim().length === 0) {
      throw new Error("Sandcastle execution requires a non-empty task.request");
    }
    if (
      !repositoryPath ||
      !branch ||
      (!checksOnly &&
        ((!model && modelSelection !== null) ||
          (modelSelection?.provider !== "claude" && !codexHome))) ||
      !cacheDirectory
    ) {
      throw new Error(
        "Sandcastle execution requires --repo, --branch, --model, and task cache directory; Codex requires --codex-home; Claude requires --claude-token-file before execution"
      );
    }
    if (!runtimeDirectory)
      throw new Error(
        "Sandcastle execution requires a task-owned runtime directory"
      );
    if (
      !Array.isArray(checks) ||
      checks.some((command) => !command.trim()) ||
      (!exploration && checks.length === 0)
    ) {
      throw new Error(
        "Sandcastle execution requires check commands (from .factory.json) unless running Explore"
      );
    }
    if (
      !Array.isArray(setup) ||
      setup.some((command) => typeof command !== "string" || !command.trim())
    ) {
      throw new Error("Sandcastle setup commands must be non-blank strings");
    }
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(branch) ||
      branch.includes("..") ||
      branch.endsWith("/")
    ) {
      throw new Error("Branch must be a safe, explicit Git branch name");
    }

    this.task = task;
    this.sourceRepositoryPath = resolve(repositoryPath);
    this.runtimeDirectory = resolve(runtimeDirectory);
    this.createWorktree = createWorktreeImpl;
    this.resolveGitTool = resolveGitTool;
    this.sandboxProvider = sandboxProvider;
    this.requiresTerminationConfirmation = requiresTerminationConfirmation;
    this.branch = branch;
    this.modelSelection = checksOnly
      ? null
      : modelSelection === undefined
        ? resolveModelSelection({ runner: "sandcastle", model })
        : modelSelection;
    if (this.modelSelection) assertModelSelection(this.modelSelection);
    this.model = this.modelSelection?.model;
    this.codexHome =
      checksOnly || this.modelSelection?.provider === "claude"
        ? undefined
        : resolve(codexHome);
    this.claudeTokenFile = checksOnly ? undefined : claudeTokenFile;
    this.checks = checks;
    this.setup = setup;
    this.exploration = exploration;
    this.runRepository = runRepository;
    this.recordTaskWorkspace = recordTaskWorkspace;
    this.commandTimeoutMs = COMMAND_TIMEOUT_MS;
    this.deadlineMinutes = deadlineMinutes;
    this.diagnosticsDirectory = resolve(diagnosticsDirectory);
    this.runId = runId;
    this.cacheDirectory = resolve(cacheDirectory);
    this.gitToolPath = undefined;
    this.sandbox = undefined;
    this.taskSandboxes = undefined;
    this.phaseCounts = new Map();
    // The agent's CODEX_HOME is mounted at the same path in the sandbox, so its sessions are already on the host.
    // Sandcastle copies and resumes from here instead of the default ~/.codex/sessions.
    this.codexSessionStorage = {
      hostSessionsDir: join(
        this.codexHome ?? this.runtimeDirectory,
        "sessions"
      ),
      sandboxSessionsDir: join(
        this.codexHome ?? this.runtimeDirectory,
        "sessions"
      ),
    };
    this.findCodexSession = (id) =>
      findCodexSessionOnHost(id, this.codexSessionStorage.hostSessionsDir);
    this.claudeSessionStorage = {
      // Host capture must not be beneath a model-writable mount: a model could
      // otherwise redirect the native host copy through a symlink.
      hostProjectsDir: join(this.diagnosticsDirectory, "claude-sessions"),
    };
  }

  async run(phase, context) {
    if (phase !== "checks") {
      assertModelSelection(this.modelSelection);
      if (
        context.modelSelection !== undefined &&
        (context.modelSelection?.provider !== this.modelSelection.provider ||
          context.modelSelection?.model !== this.modelSelection.model)
      )
        throw new Error(
          "Phase selection does not match the runner's saved requested identity"
        );
    }
    if (this.exploration && phase !== "exploration")
      throw new Error("Explore runner only supports exploration");
    this.adoptRunRepository(context);
    if (phase !== "checks" && this.modelSelection.provider === "claude")
      await this.readClaudeToken({ validateOnly: true });
    await this.open(context.signal, context.currentHead, {
      recordSandboxHooks: context.recordSandboxHooks,
      recordSandcastleIgnore: context.recordSandcastleIgnore,
    });
    if (phase === "checks") {
      // Checks run model-authored code, so they get the same source-git detection as a model phase.
      const guard = await this.sourceGitGuard();
      await context.readyForFirstTurn?.();
      const aroundChecks = (work) =>
        guard.around(work, { onInformational: context.recordSourceGitNotes });
      // Baseline ref creation/retention belongs to the host, outside the guarded sandbox lifetime.
      return context.baseline
        ? await this.runChecks(context, aroundChecks)
        : await aroundChecks(() => this.runChecks(context));
    }
    if (
      !["implementation", "review", "correction", "exploration"].includes(phase)
    ) {
      throw new Error(`Unsupported Sandcastle phase: ${phase}`);
    }
    return await this.runAgentPhase(phase, context);
  }

  // `discard` also removes the task worktree and branch that Sandcastle would keep (see `open`).
  // The engine supplies an independent run's repository with each phase. It becomes the root of everything this
  // runner does (worktrees, baselines, guards, hooks, mounts) before the first sandbox opens; the source checkout
  // the CLI named is never a fallback, and a sandbox already opened elsewhere cannot be moved into it.
  adoptRunRepository({ runRepository, recordTaskWorkspace }) {
    if (!runRepository) return;
    const path = resolve(runRepository.repositoryPath);
    if (this.sandbox || this.runRepository) {
      if (this.runRepository?.repositoryPath !== runRepository.repositoryPath)
        throw new Error(
          `Phase runner is not rooted in run repository ${path}; refusing to continue in another repository`
        );
      return;
    }
    this.runRepository = runRepository;
    this.sourceRepositoryPath = path;
    this.recordTaskWorkspace ??= recordTaskWorkspace;
  }

  async close({ discard = false } = {}) {
    // Keep the handle and the original outcome. Native wrappers may make a second
    // close a no-op even when the first failed. Never reopen after cleanup starts.
    this.closing = true;
    this.closeOutcome ??= (async () => {
      await closeExecution(this.taskSandboxes, { discard });
      if (this.cleanupFailure) throw this.cleanupFailure;
      this.sandbox = undefined;
      this.taskSandboxes = undefined;
    })();
    return this.closeOutcome;
  }

  async open(
    signal,
    expectedHead = this.task.input.head,
    { recordSandboxHooks, recordSandcastleIgnore } = {}
  ) {
    if (this.closing)
      throw new Error("Execution cleanup has started; start a new run");
    if (this.sandbox) return;
    signal?.throwIfAborted();
    if (this.runRepository)
      reopenRunRepository(this.runRepository, {
        full: false,
        git: hostGitPassthroughStderr,
      });
    if (!(await stat(this.sourceRepositoryPath)).isDirectory())
      throw new Error("--repo must point to a directory");
    if (this.codexHome) {
      const codeHomeStat = await stat(this.codexHome);
      if (!codeHomeStat.isDirectory())
        throw new Error("--codex-home must point to a directory");
      this.codexHome = await realpath(this.codexHome);
      const personalCodexHome = await realpathOrOriginal(
        resolve(homedir(), ".codex")
      );
      const pathFromPersonalHome = relative(personalCodexHome, this.codexHome);
      if (
        pathFromPersonalHome === "" ||
        (!pathFromPersonalHome.startsWith("..") &&
          !isAbsolute(pathFromPersonalHome))
      ) {
        throw new Error(
          "Refusing to mount the personal ~/.codex directory; use task-owned Codex auth state"
        );
      }
      const authFile = await lstat(join(this.codexHome, "auth.json"));
      if (
        !authFile.isFile() ||
        authFile.isSymbolicLink() ||
        (process.getuid && authFile.uid !== process.getuid())
      ) {
        throw new Error(
          "--codex-home must contain the task-owned auth.json file"
        );
      }
      if ((codeHomeStat.mode & 0o077) !== 0 || (authFile.mode & 0o077) !== 0) {
        throw new Error("--codex-home and auth.json must be owner-only");
      }
    }
    const ambient = DISALLOWED_PROVIDER_ENV.filter((key) => process.env[key]);
    if (this.modelSelection?.provider === "claude" && ambient.length)
      throw new Error(
        `Remove ambient provider credentials/overrides before running: ${ambient.join(", ")}`
      );
    await this.assertNoApiKeysInSandcastleEnv(this.sourceRepositoryPath);
    if (
      this.modelSelection?.provider === "claude" &&
      this.runRepository?.sourcePath
    )
      await this.assertNoApiKeysInSandcastleEnv(this.runRepository.sourcePath);
    await mkdir(this.diagnosticsDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.diagnosticsDirectory, 0o700);
    await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.cacheDirectory, 0o700);
    await mkdir(this.runtimeDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.runtimeDirectory, 0o700);
    if (this.modelSelection?.provider === "claude")
      ensurePrivateDirectory(this.claudeSessionStorage.hostProjectsDir);

    const originalPath = process.env.PATH ?? "";
    const gitToolPath = this.resolveGitTool();
    this.gitToolPath = gitToolPath;
    ensureLocalBranch(
      this.gitToolPath,
      this.sourceRepositoryPath,
      this.branch,
      // An independent run reopens at its recorded head (verified against the task ref above), not its base.
      this.runRepository ? expectedHead : this.task.input.head
    );
    // Before the first worktree: Sandcastle writes `.sandcastle/worktrees/` inside the source checkout.
    await this.prepareSandcastleIgnore(recordSandcastleIgnore);
    process.env.PATH = `${dirname(gitToolPath)}:${originalPath}`;
    try {
      const { readOnlyMounts: sourceGitMounts, sandboxEnv: sourceGitEnv } =
        await this.sourceGitGuard();
      const workspaceMetadataPaths = await existingFiles(
        this.sourceRepositoryPath,
        ["pyproject.toml"]
      );
      // resolveGitTool above ran xcrun on the host, so its cache file exists when xcrun works at all.
      const xcrunCachePath = (
        await existingFiles(hostDarwinTempDirectory(), ["xcrun_db"])
      )[0];
      // Native managed named-branch worktree beneath the source checkout; no external clone and no fallback.
      // Model phases and checks get separate sandboxes on it: only checks see the host /tmp (see the README).
      this.nativeExecutionStarted =
        this.sandboxProvider === seatbelt ||
        this.requiresTerminationConfirmation(this.sandboxProvider);
      this.taskSandboxes = await openTaskSandboxes({
        createWorktree: this.createWorktree,
        worktree: {
          cwd: this.sourceRepositoryPath,
          branch: this.branch,
          baseBranch: this.task.input.head,
        },
        sandboxProvider: this.sandboxProvider,
        // The repo's setup runs in the model sandbox only (see task-sandboxes.mjs for why it is not a hook).
        setupCommands: this.setup,
        setupTimeoutMs: this.commandTimeoutMs,
        recordSetup: (record) => this.writeSetupDiagnostic(record),
        // Host-side, before setup: the hooks the model's commits need (see sandbox-hooks.mjs).
        prepareWorktree: (worktreePath) =>
          this.prepareSandboxHooks(worktreePath, recordSandboxHooks),
        signal,
        preserveWorktree:
          Boolean(this.runRepository) || this.nativeExecutionStarted,
        preserveBaselineWorktree: this.nativeExecutionStarted,
        onCleanupFailure: (error) => {
          this.cleanupFailure ??= error;
        },
        recordTaskWorkspace: this.recordTaskWorkspace,
        // Sandcastle keeps a dirty worktree and the branch after close; a baseline worktree is throwaway.
        discardWorktree: ({ worktreePath, branch }) =>
          this.discardWorktree({ worktreePath, branch }),
        optionsFor: (scope) =>
          nativeSandboxOptions({
            codexHome: this.codexHome,
            cacheDirectory: this.cacheDirectory,
            runtimeDirectory: this.runtimeDirectory,
            hostTemp: scope === "checks",
            workspaceMetadataPaths,
            xcrunCachePath,
            sourceGitMounts,
            sourceGitEnv,
            originalSourcePath: this.runRepository?.sourcePath,
            originalSourceCommonDirectory:
              this.runRepository?.sourceCommonDirectory,
          }),
      });
      this.sandbox = this.taskSandboxes.model;
    } finally {
      process.env.PATH = originalPath;
    }

    // Sandcastle keeps a dirty worktree and its branch on close; set when they are of no further use.
    let discardOnClose = false;
    try {
      signal?.throwIfAborted();
      const actualHead = await this.readHead();
      if (actualHead !== expectedHead) {
        throw new Error(
          `Sandcastle worktree started at ${actualHead}, expected ${expectedHead}`
        );
      }
      const dirty = await this.readWorkingTreeStatus();
      if (dirty && this.runRepository)
        // A reopened run workspace holds work from before the interruption: never clean, reset or discard it.
        throw new Error(
          `The run repository's task workspace has uncommitted or untracked work, which is retained untouched:\n${dirty}`
        );
      if (dirty && this.setup.length > 0) {
        // Setup output must be ignored before a new run can use this repository.
        discardOnClose = true;
        throw new Error(
          `Setup left uncommitted changes in the new worktree; the setup output must be gitignored:\n${dirty}`
        );
      }
      if (dirty) throw new Error("New Sandcastle worktree is not clean");
      const envResult = await this.exec(
        `node -e 'process.stdout.write(JSON.stringify(${JSON.stringify(DISALLOWED_PROVIDER_ENV)}.filter((key)=>Boolean(process.env[key]))) )'`
      );
      const presentKeys = parseJson(
        envResult.stdout,
        "sandbox API-key preflight"
      );
      if (!Array.isArray(presentKeys) || presentKeys.length > 0) {
        throw new Error(
          "Sandbox environment contains disallowed provider configuration"
        );
      }
    } catch (error) {
      try {
        await this.close({ discard: discardOnClose });
      } catch (closeError) {
        error.closeError = String(closeError);
      }
      throw error;
    }
  }

  // Records whether the source checkout ignores Sandcastle's own output (see sandcastle-ignore.mjs).
  async prepareSandcastleIgnore(recordSandcastleIgnore) {
    const outcome = await ensureSandcastleIgnore({
      repositoryPath: this.sourceRepositoryPath,
      git: (cwd, ...args) =>
        execFileSync(this.gitToolPath, args, {
          cwd,
          encoding: "utf8",
          env: gitChildEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        }).trim(),
    });
    await this.writeDiagnostic(
      `${this.task.id}-sandcastle-ignore-run-${this.runId ?? "untracked"}.json`,
      `${JSON.stringify({ taskId: this.task.id, ...outcome }, null, 2)}\n`
    );
    await recordSandcastleIgnore?.(outcome);
  }

  // The outcome goes to the run's diagnostics and to the engine, so a model commit that ran without the
  // repository's hooks is never silent.
  async prepareSandboxHooks(worktreePath, recordSandboxHooks) {
    const outcome = await provisionSandboxHooks({
      sourcePath: this.sourceRepositoryPath,
      worktreePath,
      git: (cwd, ...args) =>
        execFileSync(this.gitToolPath, args, {
          cwd,
          encoding: "utf8",
          env: gitChildEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        }).trim(),
    });
    await this.writeDiagnostic(
      `${this.task.id}-sandbox-hooks-run-${this.runId ?? "untracked"}.json`,
      `${JSON.stringify({ taskId: this.task.id, ...outcome }, null, 2)}\n`
    );
    // Also on stderr, so an operator watching the run sees commits ran without hooks before the report is read.
    if (outcome.outcome === "unavailable")
      console.error(describeSandboxHooks(outcome));
    await recordSandboxHooks?.(outcome);
  }

  // Host-side removal of a throwaway worktree and its branch (the same three steps as the operator cleanup
  // command, each tolerating "already gone"), so the source checkout's refs end as they began.
  discardWorktree({ worktreePath, branch }) {
    const git = (args) => {
      try {
        execFileSync(this.gitToolPath, args, {
          cwd: this.sourceRepositoryPath,
          stdio: "ignore",
          env: gitChildEnv(),
        });
      } catch {
        // Already removed by Sandcastle: nothing to do.
      }
    };
    if (worktreePath) git(["worktree", "remove", "--force", worktreePath]);
    git(["worktree", "prune"]);
    git(["branch", "-D", branch]);
  }

  // The guard for the source checkout's git data (see source-git-guard.mjs), opened once per runner.
  sourceGitGuard() {
    this.guard ??= openSourceGitGuard({
      git: (args) =>
        execFileSync(this.gitToolPath, args, {
          cwd: this.sourceRepositoryPath,
          encoding: "utf8",
          env: gitChildEnv(),
        }).trim(),
      taskBranch: this.branch,
    });
    return this.guard;
  }

  async assertNoApiKeysInSandcastleEnv(repositoryPath) {
    const envFile = join(repositoryPath, ".sandcastle", ".env");
    let contents;
    try {
      contents = await readFile(envFile, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    const keys = new Set(
      [
        ...contents.matchAll(
          /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gmu
        ),
      ].map((match) => match[1])
    );
    const configured = DISALLOWED_PROVIDER_ENV.filter((name) => keys.has(name));
    if (configured.length > 0) {
      throw new Error(
        `Remove provider credentials/overrides from .sandcastle/.env before running: ${configured.join(", ")}`
      );
    }
  }

  async readClaudeToken({ validateOnly = false } = {}) {
    if (!this.claudeTokenFile)
      throw new Error(
        "Claude requires --claude-token-file pointing to privately provisioned subscription setup-token; no API fallback"
      );
    const path = await realpath(this.claudeTokenFile);
    const entry = await lstat(this.claudeTokenFile);
    const parent = await stat(dirname(path));
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      parent.mode & 0o077 ||
      (process.getuid && parent.uid !== process.getuid())
    )
      throw new Error(
        "Claude subscription token file and parent must be owner-only and operator-owned; symlinks are refused"
      );
    for (const root of [
      "/tmp",
      "/var/tmp",
      this.sourceRepositoryPath,
      this.runRepository?.sourcePath,
      this.runtimeDirectory,
      this.cacheDirectory,
      this.diagnosticsDirectory,
    ].filter(Boolean)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      if (containsPath(await realpathOrOriginal(root), path))
        throw new Error(
          "Claude subscription token must be outside repositories, host temporary directories and sandbox/evidence storage"
        );
    }
    const file = await open(
      this.claudeTokenFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.mode & 0o077 ||
        (process.getuid && info.uid !== process.getuid())
      )
        throw new Error(
          "Claude subscription token file and parent must be owner-only and operator-owned; symlinks are refused"
        );
      if (validateOnly) return;
      const token = (await file.readFile("utf8")).trim();
      if (!token || /\s|\0/u.test(token))
        throw new Error(
          "Claude subscription token file must contain one nonblank token"
        );
      return token;
    } finally {
      await file.close();
    }
  }

  async nativeFailure(error, signal, phase, count) {
    if (this.modelSelection.provider !== "claude") throw error;
    if (signal?.aborted)
      throw signal.reason ?? new Error("Claude invocation aborted");
    await this.writeDiagnostic(
      `${this.task.id}-${phase}-${count}-native-error.txt`,
      error instanceof Error ? error.message : String(error)
    );
    // Sandcastle can include launcher text and raw provider output in exceptions.
    // Its parser does not establish auth/quota/reset/transport classifications.
    throw new Error(
      "Claude invocation failed; inspect private diagnostics locally, verify subscription token expiry/revocation, requested model availability and connectivity; no provider fallback or additional retry"
    );
  }

  // Every checks attempt runs in a checks sandbox of its own with the repo's setup run in it first; a baseline
  // run (`context.baseline`, `context.head` = the baseline commit) uses a throwaway worktree at that commit
  // instead. The task worktree is never touched. Failed setup is a failed result, so it is attributed like a check.
  async runChecks(context, aroundBaselineChecks) {
    const run = (sandbox) => this.runChecksIn(context, sandbox);
    try {
      return context.baseline
        ? await this.taskSandboxes.withBaselineChecks(
            context.head,
            run,
            aroundBaselineChecks
          )
        : await this.taskSandboxes.withChecks(run);
    } catch (error) {
      if (!error?.setupFailure) throw error;
      return {
        result: "failed",
        findings: [setupFinding(error.setupFailure)],
        setupFailure: error.setupFailure,
      };
    }
  }

  async runChecksIn(context, sandbox) {
    const checkTempRoot = await this.prepareCheckEnvironment(sandbox);
    const failures = [];
    const diagnostics = [];
    const attempt = context.checkAttempt ?? 1;
    const attemptPrefix = `check-${context.baseline ? "baseline-" : ""}attempt-${String(attempt).padStart(3, "0")}`;
    for (const [index, command] of this.checks.entries()) {
      context.signal?.throwIfAborted();
      const name = `check-${String(index + 1).padStart(2, "0")}`;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      const checkTempDirectory = await mkdtemp(join(checkTempRoot, "check-"));
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await chmod(checkTempDirectory, 0o700);
      try {
        const stdout = `${attemptPrefix}-${name}.stdout`;
        const stderr = `${attemptPrefix}-${name}.stderr`;
        let result;
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
          result = await this.execWithDeadline(
            `TMPDIR=${shellQuote(checkTempDirectory)} ${command}`,
            this.commandTimeoutMs,
            context.signal,
            sandbox
          );
        } catch (error) {
          const failure =
            error instanceof Error ? error : new Error(String(error));
          const metadataName = `${attemptPrefix}-${name}.error.json`;
          const partialStdout =
            typeof failure.partialStdout === "string"
              ? failure.partialStdout
              : "";
          if (failure.partialStdoutAvailable) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
            await this.writeDiagnostic(stdout, partialStdout);
            diagnostics.push(stdout);
          }
          const diagnostic = {
            result: "error",
            head: context.currentHead ?? this.task.input.head,
            attempt,
            check: name,
            reason: failure.message,
            partialOutput: {
              stdout: failure.partialStdoutAvailable
                ? "captured"
                : "unavailable",
              stderr: "unavailable",
              stdoutTruncated: Boolean(failure.partialStdoutTruncated),
            },
          };
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
          await this.writeDiagnostic(
            metadataName,
            `${JSON.stringify(diagnostic, null, 2)}\n`
          );
          diagnostics.push(metadataName);
          failure.diagnostics = diagnostics;
          failure.checkDiagnostic = diagnostic;
          throw failure;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
        await this.writeDiagnostic(stdout, result.stdout);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
        await this.writeDiagnostic(stderr, result.stderr);
        diagnostics.push(stdout, stderr);
        if (result.exitCode !== 0) {
          const output = `${result.stdout}\n${result.stderr}`.trim();
          failures.push(
            `${name} exited with code ${result.exitCode}${output ? `\n${output.slice(-4000)}` : ""}`
          );
        }
      } finally {
        if (!this.nativeExecutionStarted)
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
          await rm(checkTempDirectory, { recursive: true, force: true });
      }
    }
    return failures.length === 0
      ? { result: "passed", diagnostics }
      : { result: "failed", findings: failures, diagnostics };
  }

  async prepareCheckEnvironment(sandbox) {
    const tempRoot = join(this.runtimeDirectory, "tmp");
    await this.exec(`mkdir -p ${shellQuote(tempRoot)}`, sandbox);
    await this.exec(`chmod 700 ${shellQuote(tempRoot)}`, sandbox);
    return tempRoot;
  }

  async runAgentPhase(phase, context) {
    const beforeHead = await this.readHead();
    const beforeStatus = await this.readWorkingTreeStatus();
    if (beforeHead !== context.currentHead || beforeStatus) {
      throw new Error(
        `Refusing ${phase}: worktree does not match the coordinator's clean reviewed head`
      );
    }

    const built = await buildPhasePrompt(
      phase,
      this.task,
      context,
      this.checks
    );
    const count =
      context.phaseAttempt ?? (this.phaseCounts.get(phase) ?? 0) + 1;
    this.phaseCounts.set(phase, count);
    const logPath = join(
      this.diagnosticsDirectory,
      `${this.task.id}-${phase}-${count}.log`
    );
    const continuationLogPath = join(
      this.diagnosticsDirectory,
      `${this.task.id}-${phase}-${count}-continuation.log`
    );
    const preflightPath = join(
      this.diagnosticsDirectory,
      `${this.task.id}-${phase}-attempt-${String(count).padStart(3, "0")}-preflight.json`
    );
    const sourceBefore = await captureRepositorySnapshot(
      this.sourceRepositoryPath,
      this.gitToolPath
    );
    const boundary = {
      invocation: {
        runner: "sandcastle",
        runId: this.runId,
        coordinatorPid: process.pid,
        model: this.model,
        modelSelection: this.modelSelection,
        sourceRepositoryPath: this.sourceRepositoryPath,
        branch: this.branch,
        authDirectory: this.codexHome,
        deadlineMinutes: this.deadlineMinutes,
        checks: this.checks,
        providerFallback: "none",
      },
      sourceBefore,
      taskWorktreeBefore: { head: beforeHead, status: beforeStatus },
      modelInvoked: false,
    };
    await this.writeDiagnostic(
      preflightPath.split("/").at(-1),
      `${JSON.stringify(boundary, null, 2)}\n`
    );
    let result;
    // The latest model turn and what its output held, read once per turn. Kept even when the guard then rejects the
    // phase and `result` is never assigned.
    let turn;
    let read;
    let accepted = false;
    // The model's parsed result, once the phase has accepted the final turn's output.
    let output;
    // Set when the first turn had no readable result and the model was resumed once (see CONTINUATION_PROMPT).
    let continuation;
    // The final turn's evidence record, once captured.
    let finalEvidence;
    let agentTempDirectory;
    let streamTail = "";
    let streamErrors = "";
    const captureAgentStreamEvent = (event) => {
      if (event?.type !== "raw" || typeof event.line !== "string") return;
      const line = event.line.endsWith("\n") ? event.line : `${event.line}\n`;
      streamTail = appendBounded(streamTail, line);
      const errorText = streamErrorText(event);
      if (errorText !== null)
        streamErrors = appendBounded(streamErrors, `${errorText}\n`);
    };
    const phaseErrorPath = `${this.task.id}-${phase}-${count}-model-error.txt`;
    const modelLogging = (path) => ({
      type: "file",
      path,
      onAgentStreamEvent: captureAgentStreamEvent,
    });
    try {
      agentTempDirectory = await this.createAgentTempDirectory();
      boundary.agentTempDirectory = agentTempDirectory;
      await this.probeAgentSandbox(agentTempDirectory);
      boundary.modelInvoked = true;
      await context.readyForFirstTurn?.();
      await this.writeDiagnostic(
        preflightPath.split("/").at(-1),
        `${JSON.stringify(boundary, null, 2)}\n`
      );
      const guard = await this.sourceGitGuard();
      if (this.nativeExecutionStarted) {
        writePrivate(logPath.replace(/\.log$/, ".raw.log"), "");
        writePrivate(continuationLogPath.replace(/\.log$/, ".raw.log"), "");
      }
      // A turn with no readable result gets one resumed turn inside the same guarded region, so the source git
      // guard, the sandbox (hooks included) and the agent's TMPDIR and env cover it exactly as the first.
      result = await guard.around(
        async () => {
          const first = (turn = await this.sandbox
            .run({
              name: `factory-${phase}`,
              // Sandcastle exports agent-provider env ahead of the agent command, overriding Seatbelt's default TMPDIR.
              agent:
                this.modelSelection.provider === "claude"
                  ? claudeCode(this.model, {
                      captureSessions: true,
                      sessionStorage: this.claudeSessionStorage,
                      permissionMode: "bypassPermissions",
                      env: {
                        ...agentTempEnvironment(agentTempDirectory),
                        CLAUDE_CODE_TMPDIR: agentTempDirectory,
                        CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB: "0",
                        CLAUDE_CODE_OAUTH_TOKEN: await this.readClaudeToken(),
                      },
                    })
                  : codex(this.model, {
                      captureSessions: true,
                      sessionStorage: this.codexSessionStorage,
                      ...(agentTempDirectory
                        ? { env: agentTempEnvironment(agentTempDirectory) }
                        : {}),
                    }),
              promptFile: built.promptFile,
              promptArgs: built.arguments,
              maxIterations: 1,
              // Per turn: a resumed turn gets the full limit again, so a phase can take about twice as long.
              idleTimeoutSeconds: PHASE_TIMEOUT_SECONDS,
              completionTimeoutSeconds: 15,
              signal: context.signal,
              logging: modelLogging(logPath.replace(/\.log$/, ".raw.log")),
            })
            .catch((error) =>
              this.nativeFailure(error, context.signal, phase, count)
            ));
          const firstRead = (read = readAgentResult(first.stdout, phase));
          if (firstRead.kind === "valid" || typeof first.resume !== "function")
            return first;
          const firstEvidence = await this.captureTurnEvidence(
            first,
            built,
            context,
            firstRead
          );
          continuation = {
            kind: firstRead.kind,
            reason: firstRead.error,
            firstRead,
            firstEvidence,
            resumed: false,
          };
          await context.recordContinuation?.({
            kind: continuation.kind,
            reason: continuation.reason,
            evidence: [firstEvidence?.path],
          });
          let resumed;
          try {
            resumed = await first
              .resume(
                firstRead.kind === "invalid"
                  ? invalidResultPrompt(firstRead)
                  : CONTINUATION_PROMPT,
                {
                  logging: modelLogging(
                    continuationLogPath.replace(/\.log$/, ".raw.log")
                  ),
                }
              )
              .catch((error) =>
                this.nativeFailure(error, context.signal, phase, count)
              );
          } catch (error) {
            // An abort ends the phase as it does in the first turn.
            if (context.signal?.aborted) throw error;
            throw resumeFailure(error, firstRead, firstEvidence);
          }
          turn = resumed;
          read = readAgentResult(resumed.stdout, phase);
          continuation.resumed = true;
          // Commits made in either turn are the phase's commits.
          return {
            ...resumed,
            commits: [...first.commits, ...resumed.commits],
          };
        },
        { onInformational: context.recordSourceGitNotes }
      );
      finalEvidence = await this.captureTurnEvidence(
        turn,
        built,
        context,
        read
      );
      if (continuation)
        await context.recordContinuation?.({
          kind: continuation.kind,
          reason: continuation.reason,
          evidence: [continuation.firstEvidence?.path, finalEvidence?.path],
        });
      // Checked here so an unreadable result is a failure of the guarded region: it keeps the model's commit and
      // names the evidence file that holds the raw output (each turn's, after a continuation).
      if (read.kind !== "valid") {
        const evidence = rawOutputEvidence(
          continuation?.firstEvidence,
          finalEvidence
        );
        // A block that is present but unusable ends as the typed outcome; a missing one stays a plain failure.
        if (read.kind === "invalid")
          throw await this.invalidResultError({
            phase,
            read,
            finalEvidence,
            continuation,
            commits: result.commits,
            beforeHead,
            message: readFailure(read, evidence).message,
          });
        throw readFailure(read, evidence);
      }
      output = read.output;
      accepted = true;
    } catch (caughtError) {
      let error = caughtError;
      const stderrText = error instanceof Error ? error.message : String(error);
      const capturedStream = streamErrors || streamTail;
      if (capturedStream || stderrText) {
        const diagnostic = [
          "stderr:",
          stderrText.slice(-MODEL_ERROR_OUTPUT_LIMIT),
          "",
          "stdout stream:",
          capturedStream.slice(-MODEL_ERROR_OUTPUT_LIMIT),
        ].join("\n");
        await this.writeDiagnostic(phaseErrorPath, diagnostic);
        if (capturedStream && !stderrText.includes(capturedStream.trim())) {
          const excerpt = appendBounded(
            `${stderrText}\nModel output excerpt:\n`,
            capturedStream
          );
          const enriched = new Error(excerpt);
          enriched.name = error?.name ?? "Error";
          for (const key of [
            "kind",
            "phase",
            "turns",
            "blocks",
            "cause",
            "setupFailure",
            "sourceGitChanges",
          ])
            if (error?.[key] !== undefined) enriched[key] = error[key];
          error = enriched;
        } else if (stderrText.length > MODEL_ERROR_OUTPUT_LIMIT) {
          error.message = stderrText.slice(-MODEL_ERROR_OUTPUT_LIMIT);
        }
      }
      if (error?.sourceGitChanges)
        boundary.sourceGitChanges = error.sourceGitChanges;
      if (boundary.modelInvoked) {
        // The guard can reject the phase before its result was accepted; the account is still worth keeping.
        output ??= read?.output;
        await this.attachModelWork(error, phase, output, beforeHead);
        if (continuation) {
          // The phase ended inside or after the resumed turn: its evidence is the turn if it returned, else a marker.
          finalEvidence ??= await this.captureLastTurnEvidence(
            continuation.resumed ? turn : undefined,
            built,
            context,
            read
          );
          await context.recordContinuation?.({
            kind: continuation.kind,
            reason: continuation.reason,
            evidence: [continuation.firstEvidence?.path, finalEvidence?.path],
          });
        } else if (!result) {
          await context.captureEvidence?.({
            promptEvidence: unavailablePromptEvidence(
              "the attempt ended abruptly before native prompt evidence could be retained"
            ),
          });
        }
      }
      throw error;
    } finally {
      if (agentTempDirectory && !this.nativeExecutionStarted)
        await rm(agentTempDirectory, { recursive: true, force: true });
      boundary.sourceAfter = await captureRepositorySnapshot(
        this.sourceRepositoryPath,
        this.gitToolPath
      );
      try {
        boundary.taskWorktreeAfter = {
          head: await this.readHead(),
          status: await this.readWorkingTreeStatus(),
        };
      } catch (error) {
        boundary.taskWorktreeAfter = {
          unavailable: error instanceof Error ? error.message : String(error),
        };
      }
      await this.writeDiagnostic(
        preflightPath.split("/").at(-1),
        `${JSON.stringify(boundary, null, 2)}\n`
      );
      for (const [path, valid] of [
        [
          logPath,
          continuation
            ? continuation.firstRead.kind === "valid"
            : read?.kind === "valid",
        ],
        [continuationLogPath, continuation?.resumed && read?.kind === "valid"],
      ]) {
        const rawPath = path.replace(/\.log$/, ".raw.log");
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
        await chmodIfPresent(rawPath);
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
          const raw = await readFile(rawPath);
          // Sandcastle FileDisplay appends terminal status after model output, followed only by
          // context-window lines. Match that suffix once; identical model prose must survive.
          // Presentation only: retain the native diagnostic bytes in the raw log.
          const presented =
            accepted && valid
              ? Buffer.from(
                  raw
                    .toString("latin1")
                    .replace(
                      /^Run complete: reached 1 iteration\(s\) without completion signal\.\r?\n(?=(?:Context window: [^\n]*\n)*$(?![\s\S]))/m,
                      ""
                    ),
                  "latin1"
                )
              : raw;
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
          await writeFile(path, presented, { mode: 0o600 });
        } catch (error) {
          // oxlint-disable-next-line eslint/no-unsafe-finally -- An unexpected diagnostic-write failure must fail the phase instead of returning an accepted result.
          if (error.code !== "ENOENT" && error.code !== "EACCES") throw error;
        }
      }
      await chmodIfPresent(logPath);
      await chmodIfPresent(continuationLogPath);
      // Sandcastle copied the session onto the host; it holds the prompt and the model's output.
      await makeTreePrivate(
        this.modelSelection.provider === "claude"
          ? this.claudeSessionStorage.hostProjectsDir
          : this.codexSessionStorage.hostSessionsDir
      );
    }

    try {
      return await this.finishPhase(phase, { result, output, beforeHead });
    } catch (error) {
      await this.attachModelWork(error, phase, output, beforeHead);
      throw error;
    }
  }

  // The outcome for a result block that was still invalid after the resume. The head is git's, claimed only when it
  // moved off the phase's starting head; the commits are the ones the sandbox recorded. Nothing comes from the blocks.
  async invalidResultError({
    phase,
    read,
    finalEvidence,
    continuation,
    commits,
    beforeHead,
    message,
  }) {
    const turn = (turnRead, evidence) => ({
      kind: turnRead.kind,
      error: turnRead.error,
      blocks: turnRead.blocks,
      ...(evidence ? { evidence } : {}),
    });
    let head;
    try {
      const afterHead = await this.readHead();
      if (afterHead !== beforeHead) head = afterHead;
    } catch {
      // The worktree is unreadable; report no head.
    }
    return new InvalidResultError({
      phase,
      turns: [
        ...(continuation?.resumed
          ? [turn(continuation.firstRead, continuation.firstEvidence)]
          : []),
        turn(read, finalEvidence),
      ],
      head,
      commits,
      message,
    });
  }

  // The evidence for the last turn of a failed phase: its returned run, or the unavailable marker when it has none.
  captureLastTurnEvidence(turn, built, context, read) {
    if (turn) return this.captureTurnEvidence(turn, built, context, read);
    return context.captureEvidence?.({
      promptEvidence: unavailablePromptEvidence(
        "the resumed turn ended before it returned a result"
      ),
    });
  }

  // One model turn's returned run, retained as evidence together with the prompt evidence for its session and
  // what the coordinator read from it (`read`: the kind, the exact error text and every block's raw text).
  async captureTurnEvidence(turn, built, context, read) {
    const sessionId = turn.iterations?.find(
      (iteration) => iteration.sessionId
    )?.sessionId;
    const promptEvidence = await capturePromptEvidence({
      built,
      sessionId,
      findSession:
        this.modelSelection.provider === "claude"
          ? (id) =>
              findClaudeSessionOnHost(
                id,
                this.claudeSessionStorage.hostProjectsDir
              )
          : this.findCodexSession,
    });
    const resolvedModel = await this.observeResolvedModel(turn, promptEvidence);
    return context.captureEvidence?.({
      modelSelection: this.modelSelection,
      resolvedModel,
      returnedState: "available",
      returned: turn,
      promptEvidence,
      ...(read ? { resultRead: resultReadEvidence(read) } : {}),
    });
  }

  // Only native turn-context records in the attributable session describe execution identity.
  // A cumulative session can contain several models; never choose one from ambiguous history.
  async observeResolvedModel(turn, promptEvidence) {
    const unknown = { status: "unknown", model: null, provenance: null };
    try {
      const sessions = new Set(
        turn.iterations?.map((item) => item.sessionId).filter(Boolean)
      );
      if (sessions.size !== 1 || promptEvidence.form !== "native-session")
        return unknown;
      const records = (await readFile(promptEvidence.sessionPath, "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
      const models = records
        .filter((item) =>
          this.modelSelection.provider === "claude"
            ? item.type === "assistant"
            : item.type === "turn_context"
        )
        .map((item) =>
          this.modelSelection.provider === "claude"
            ? item.message?.model
            : item.payload?.model
        );
      if (
        !models.length ||
        models.some(
          (model) =>
            typeof model !== "string" ||
            !model.trim() ||
            /[\r\n\0]/u.test(model)
        ) ||
        new Set(models).size !== 1
      )
        return unknown;
      return {
        status: "known",
        model: models[0],
        provenance: {
          source:
            this.modelSelection.provider === "claude"
              ? "claude-native-assistant"
              : "codex-native-turn-context",
          sessionId: promptEvidence.sessionId,
          sessionPath: promptEvidence.sessionPath,
        },
      };
    } catch {
      return unknown;
    }
  }

  // What the coordinator requires of a phase once the model's result was read: the worktree and head it left,
  // and the result it reports. A throw here is caught by run(), which attaches the model's work to it.
  async finishPhase(phase, { result, output, beforeHead }) {
    if (phase === "exploration") {
      if ((await this.readHead()) !== beforeHead || result.commits.length > 0)
        throw new Error("Explore must not create commits");
      // Independent runs retain experimental edits for diagnosis; legacy runs discard the workspace.
      return output;
    }
    if (phase === "review") {
      // The reviewer may edit and commit; the coordinator validates the exact resulting commit.
      const afterHead = await this.readHead();
      const afterStatus = await this.readWorkingTreeStatus();
      if (afterStatus)
        throw new Error(
          "Review left uncommitted changes in the Sandcastle worktree"
        );
      const { summary, questions } = output;
      return output.result === "question"
        ? { result: "question", questions, head: afterHead }
        : {
            result: "reviewed",
            head: afterHead,
            reviewedHead: beforeHead,
            ...(summary ? { summary } : {}),
            ...fieldsOf(output, REVIEW_PULL_REQUEST_TEXT_FIELDS),
          };
    }

    const narrative = fieldsOf(output, NARRATIVE_FIELDS);
    const afterHead = await this.readHead();
    const afterStatus = await this.readWorkingTreeStatus();
    if (output.result === "question") {
      // A blocked run may end honestly incomplete after edits. Uncommitted edits stay in the worktree and are
      // summarised for the report; they are not a contract violation. Moving the head still needs a recorded commit.
      if (
        afterHead !== beforeHead &&
        !result.commits.some((commit) => commit.sha === afterHead)
      ) {
        throw new Error(
          `${phase} asked a question after moving the head without a recorded commit`
        );
      }
      const diffSummary = afterStatus
        ? await this.summarizeUncommittedChanges(afterStatus)
        : undefined;
      return {
        result: "question",
        questions: output.questions,
        ...(afterHead !== beforeHead ? { head: afterHead } : {}),
        ...narrative,
        ...(diffSummary ? { diffSummary } : {}),
      };
    }
    if (
      afterHead === beforeHead ||
      !result.commits.some((commit) => commit.sha === afterHead)
    ) {
      throw new Error(
        `${phase} must create and commit its changes before reporting completion`
      );
    }
    if (afterStatus)
      throw new Error(
        `${phase} left uncommitted changes in the Sandcastle worktree`
      );
    return {
      result: "implemented",
      head: afterHead,
      ...narrative,
      ...fieldsOf(output, PULL_REQUEST_TEXT_FIELDS),
    };
  }

  // Once the model was invoked, a phase failure of any kind keeps what the model left. The head is claimed only
  // when it moved off the phase's starting head; the source git guard also keeps a readable account without a
  // moved head, since it fires after the model finished. Nothing else is attached.
  async attachModelWork(error, phase, output, beforeHead) {
    if (typeof error !== "object" || error === null) return;
    const modelWork = await this.salvageModelWork(phase, output, beforeHead);
    if (modelWork && (modelWork.head || error.sourceGitChanges))
      error.modelWork = modelWork;
  }

  // The model's own account and the commit it left on the task branch for a phase that failed after the model
  // was invoked. Nothing is claimed that cannot be read: an unparseable result or an unmoved head contributes
  // nothing, and no work at all returns undefined. `output` is the model's parsed result, undefined when the model
  // run threw or its result was not readable.
  async salvageModelWork(phase, output, beforeHead) {
    const narrative = output ? fieldsOf(output, NARRATIVE_FIELDS) : {};
    let head;
    try {
      const afterHead = await this.readHead();
      if (afterHead !== beforeHead) head = afterHead;
    } catch {
      // The worktree is unreadable; report no head.
    }
    const work = { ...(head ? { head } : {}), ...narrative };
    return Object.keys(work).length > 0 ? work : undefined;
  }

  // Task-owned, owner-only agent TMPDIR beneath the writable runtime mount, created like the check temp roots.
  async createAgentTempDirectory() {
    const root = join(this.runtimeDirectory, "tmp");
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const directory = await mkdtemp(join(root, "agent-"));
    await chmod(directory, 0o700);
    return directory;
  }

  // Fail before the model if git or a zsh heredoc cannot work with the agent's temporary directory.
  async probeAgentSandbox(tempDirectory) {
    const environment = agentTempEnvironment(tempDirectory);
    const prefix = `TMPDIR=${shellQuote(environment.TMPDIR)} TMPPREFIX=${shellQuote(environment.TMPPREFIX)}`;
    const probeFile = join(tempDirectory, "heredoc-probe");
    const heredoc = `cat > ${shellQuote(probeFile)} <<'FACTORY_PROBE'\nfactory-heredoc-probe\nFACTORY_PROBE\ncat ${shellQuote(probeFile)} && rm ${shellQuote(probeFile)}`;
    const probes = [
      {
        name: "git status",
        command: `${prefix} git status --porcelain`,
        ok: () => true,
      },
      {
        name: "zsh heredoc",
        command: `${prefix} zsh -c ${shellQuote(heredoc)}`,
        ok: (result) => result.stdout.trim() === "factory-heredoc-probe",
      },
    ];
    for (const probe of probes) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      const result = await this.sandbox.exec(probe.command);
      if (result.exitCode !== 0 || !probe.ok(result)) {
        throw new Error(
          `Agent sandbox preflight probe "${probe.name}" failed with exit code ${result.exitCode} (TMPDIR=${environment.TMPDIR}, TMPPREFIX=${environment.TMPPREFIX}); the model was not invoked: ${`${result.stderr ?? ""}`.trim().slice(-500)}`
        );
      }
    }
  }

  async summarizeUncommittedChanges(status) {
    const diffStat = (await this.exec("git diff --stat HEAD")).stdout.trim();
    const untracked = status
      .split("\n")
      .filter((line) => line.startsWith("??"));
    return [diffStat, ...untracked].filter(Boolean).join("\n");
  }

  async exec(command, sandbox = this.sandbox) {
    const result = await sandbox.exec(command);
    if (result.exitCode !== 0) {
      throw new Error(
        `Sandbox command failed with code ${result.exitCode}: ${command}`
      );
    }
    return result;
  }

  async execWithDeadline(command, milliseconds, signal, checkSandbox) {
    let partialStdout = "";
    let partialStdoutTruncated = false;
    const execPromise = checkSandbox.exec(command, {
      onLine: (line) => {
        const next = `${partialStdout}${partialStdout ? "\n" : ""}${line}`;
        if (next.length > PARTIAL_OUTPUT_LIMIT) {
          partialStdout = next.slice(-PARTIAL_OUTPUT_LIMIT);
          partialStdoutTruncated = true;
        } else {
          partialStdout = next;
        }
      },
    });
    let timer;
    let abortHandler;
    const interrupted = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error("Deterministic check exceeded its 5-minute limit")),
        milliseconds
      );
      abortHandler = () => reject(signal.reason ?? new Error("Run aborted"));
      signal?.addEventListener("abort", abortHandler, { once: true });
      if (signal?.aborted) abortHandler();
    });
    try {
      return await Promise.race([execPromise, interrupted]);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.partialStdout = partialStdout;
      failure.partialStdoutAvailable = true;
      failure.partialStdoutTruncated = partialStdoutTruncated;
      try {
        await this.close();
      } catch (closeError) {
        failure.closeError =
          closeError instanceof Error ? closeError.message : String(closeError);
      }
      throw failure;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortHandler);
    }
  }

  async readHead() {
    const result = await this.exec("git rev-parse HEAD");
    return result.stdout.trim();
  }

  async readWorkingTreeStatus() {
    const result = await this.exec(
      "git status --porcelain --untracked-files=all"
    );
    return result.stdout.trim();
  }

  async writeDiagnostic(name, contents) {
    const path = join(this.diagnosticsDirectory, name);
    writePrivate(path, contents);
  }

  writeSetupDiagnostic(record) {
    ensurePrivateDirectory(this.diagnosticsDirectory);
    const runSegment = this.runId ?? "untracked";
    const prefix = `${this.task.id}-setup-${record.scope}-run-${runSegment}-pid-${process.pid}-attempt-${String(record.attempt).padStart(3, "0")}-command-${String(record.commandIndex).padStart(2, "0")}`;
    const eventPath = join(this.diagnosticsDirectory, `${prefix}.events.jsonl`);
    const event = {
      taskId: this.task.id,
      runId: this.runId,
      coordinatorPid: process.pid,
      ...record,
    };
    appendPrivate(eventPath, `${JSON.stringify(event)}\n`);
    if (record.event !== "finished") return;

    const stdout = `${prefix}.stdout`;
    const stderr = `${prefix}.stderr`;
    const metadata = `${prefix}.json`;
    writePrivate(join(this.diagnosticsDirectory, stdout), record.stdout);
    if (record.stderrAvailable) {
      writePrivate(join(this.diagnosticsDirectory, stderr), record.stderr);
    }
    writePrivate(
      join(this.diagnosticsDirectory, metadata),
      `${JSON.stringify(
        {
          ...event,
          stdout: undefined,
          stderr: undefined,
          stdoutDiagnostic: stdout,
          stderrDiagnostic: record.stderrAvailable ? stderr : "unavailable",
        },
        null,
        2
      )}\n`
    );
  }
}

// Result fields the runner forwards as written, each with what makes it present. The model's account is typed;
// pull request text is only checked for presence, because the engine owns the rules for a valid title and body.
const FORWARDED_FIELDS = {
  summary: (value) => typeof value === "string",
  choices: Array.isArray,
  blocker: (value) => typeof value === "string",
  prTitle: (value) => value !== undefined,
  prBody: (value) => value !== undefined,
};
const NARRATIVE_FIELDS = ["summary", "choices", "blocker"];
const PULL_REQUEST_TEXT_FIELDS = ["prTitle", "prBody"];
const REVIEW_PULL_REQUEST_TEXT_FIELDS = ["prBody"];

function fieldsOf(output, names) {
  return Object.fromEntries(
    names
      .filter((name) => FORWARDED_FIELDS[name](output[name]))
      .map((name) => [name, output[name]])
  );
}

async function captureRepositorySnapshot(repositoryPath, gitToolPath) {
  const git = (args) =>
    execFileSync(gitToolPath, args, {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain=v1", "--untracked-files=all"]);
  const lines = status ? status.split("\n") : [];
  return {
    head,
    status,
    dirty: lines.length > 0,
    changedPaths: lines.map((line) => ({
      status: line.slice(0, 2),
      path: line.slice(3),
      kind: line.startsWith("??") ? "untracked" : "tracked-change",
    })),
  };
}

// The per-user Darwin temp directory, where xcrun keeps its cache; "/nonexistent" off macOS so nothing is found.
function hostDarwinTempDirectory() {
  try {
    return execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "/nonexistent";
  }
}

async function existingFiles(directory, names) {
  const found = [];
  for (const name of names) {
    const path = join(directory, name);
    if (
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
      await stat(path).then(
        (entry) => entry.isFile(),
        () => false
      )
    )
      found.push(path);
  }
  return found;
}

export function nativeSandboxOptions({
  codexHome,
  cacheDirectory,
  runtimeDirectory,
  hostTemp = false,
  workspaceMetadataPaths = [],
  xcrunCachePath,
  sourceGitMounts = [],
  sourceGitEnv = {},
  originalSourcePath,
  originalSourceCommonDirectory,
}) {
  const options = {
    env: {
      ...sourceGitEnv,
      ...(codexHome ? { CODEX_HOME: codexHome } : {}),
      UV_CACHE_DIR: cacheDirectory,
    },
    mounts: [
      ...(codexHome ? [{ hostPath: codexHome, sandboxPath: codexHome }] : []),
      { hostPath: cacheDirectory, sandboxPath: cacheDirectory },
      {
        hostPath: runtimeDirectory,
        sandboxPath: runtimeDirectory,
      },
      // A child that scrubs its environment (and runs with cwd "/") falls back to Python's default
      // temp search, which probes /tmp itself; a task-scoped subpath does not satisfy it (observed).
      // Checks sandbox only (`hostTemp`): the model never gets host /tmp. See docs/adr/0004-tmp-is-mounted-only-on-the-checks-sandbox.md.
      ...(hostTemp ? [{ hostPath: "/tmp", sandboxPath: "/tmp" }] : []),
      // A child with a scrubbed PATH runs the /usr/bin/git xcrun shim, which prints cache-write errors
      // under Seatbelt unless the host's already-populated cache file is readable. Read-only, never written.
      // Kept on both sandboxes: one file, no secrets, and model-phase git with a scrubbed PATH needs it too.
      // Observed: uv's ancestor workspace discovery reads the checkout root's pyproject.toml from the nested worktree.
      // The source checkout's HEAD, packed-refs and description: the task never writes them, and a write there
      // can redirect or break the operator's checkout. Both sandboxes, since checks run model-authored code.
      ...sourceGitMounts,
      ...[
        ...workspaceMetadataPaths,
        ...(xcrunCachePath ? [xcrunCachePath] : []),
      ].map((path) => ({
        hostPath: path,
        sandboxPath: path,
        readonly: true,
      })),
    ],
  };
  if (originalSourcePath) {
    for (const mount of options.mounts) {
      const path = existsSync(mount.hostPath)
        ? realpathSync(mount.hostPath)
        : resolve(mount.hostPath);
      if (
        !mount.readonly &&
        [originalSourcePath, originalSourceCommonDirectory]
          .filter(Boolean)
          .some((source) => containsPath(path, source))
      )
        throw new Error(
          `Sandbox write grant includes original source: ${path}`
        );
    }
  }
  return options;
}

// Production default: macOS Command Line Tools Git via xcrun. Tests inject a different resolver.
export function resolveCommandLineToolsGit(execFile = execFileSync) {
  const gitToolPath = execFile("/usr/bin/xcrun", ["--find", "git"], {
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
  if (!gitToolPath.startsWith("/Library/Developer/CommandLineTools/usr/bin/")) {
    throw new Error("xcrun did not resolve Git inside Command Line Tools");
  }
  return gitToolPath;
}

export function ensureLocalBranch(
  gitToolPath,
  repositoryPath,
  branch,
  startPoint = `refs/remotes/origin/${branch}`
) {
  const localRefs = execFileSync(
    gitToolPath,
    ["branch", "--list", "--format=%(refname)", branch],
    {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const expectedHead = execFileSync(gitToolPath, ["rev-parse", startPoint], {
    cwd: repositoryPath,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();
  if (localRefs.includes(`refs/heads/${branch}`)) {
    const actualHead = execFileSync(gitToolPath, ["rev-parse", branch], {
      cwd: repositoryPath,
      encoding: "utf8",
      env: gitChildEnv(),
    }).trim();
    if (actualHead !== expectedHead)
      throw new Error(
        `Task branch ${branch} is at ${actualHead}, expected pinned base ${expectedHead}`
      );
    return;
  }
  execFileSync(gitToolPath, ["branch", branch, expectedHead], {
    cwd: repositoryPath,
    env: gitChildEnv(),
  });
}

const RESULT_OPEN = "<factory-result>";
const RESULT_CLOSE = "</factory-result>";

// The raw text of every block. A block ends at the first closing tag after which its content parses as JSON, so a
// closing tag quoted inside a JSON string does not cut it off; with no such tag it ends at the first one, and the
// parse error is reported from that text.
function findResultBlocks(stdout) {
  const blocks = [];
  let from = 0;
  for (;;) {
    const start = stdout.indexOf(RESULT_OPEN, from);
    if (start === -1) return blocks;
    const contentStart = start + RESULT_OPEN.length;
    let end = stdout.indexOf(RESULT_CLOSE, contentStart);
    if (end === -1) return blocks;
    const first = end;
    while (!parsesAsJson(stdout.slice(contentStart, end))) {
      end = stdout.indexOf(RESULT_CLOSE, end + RESULT_CLOSE.length);
      if (end === -1) {
        end = first;
        break;
      }
    }
    blocks.push(stdout.slice(contentStart, end));
    from = end + RESULT_CLOSE.length;
  }
}

function parsesAsJson(text) {
  try {
    JSON.parse(text.trim());
    return true;
  } catch {
    return false;
  }
}

// Reads one turn's output into exactly one kind: `missing` (no <factory-result> block), `invalid` (several blocks, one
// whose content is not valid JSON, or JSON that is the wrong shape for `phase`; `error` is the exact text) or `valid`
// (`output` is the parsed result). `blocks` is the raw text of every block found.
function readAgentResult(stdout, phase) {
  const blocks = findResultBlocks(stdout);
  if (blocks.length === 0)
    return {
      kind: "missing",
      error: "Agent output contained no <factory-result> block",
      blocks,
    };
  if (blocks.length > 1)
    return {
      kind: "invalid",
      error: `Agent output contained ${blocks.length} <factory-result> blocks, expected one`,
      blocks,
    };
  let output;
  try {
    output = JSON.parse(blocks[0].trim());
  } catch (cause) {
    return { kind: "invalid", error: cause.message, blocks, cause };
  }
  const error = resultShapeError(phase, output);
  return error
    ? { kind: "invalid", error, blocks }
    : { kind: "valid", output, blocks };
}

// The part of a read that the phase evidence keeps: the parsed output is already in the retained stdout.
function resultReadEvidence({ kind, error, blocks }) {
  return { kind, ...(error ? { error } : {}), blocks };
}

// The error for an unreadable result. `evidencePath` is where the raw output was retained; the message names it so
// the offending text can be read.
function readFailure({ error, cause }, evidencePath) {
  const where = evidencePath ? ` (raw output: ${evidencePath})` : "";
  const problem = cause
    ? `agent result did not contain valid JSON: ${error}`
    : error;
  return new Error(`${problem}${where}`, cause ? { cause } : undefined);
}

// A resume that threw: the first turn's missing result stays as the cause, and the message names its raw output.
function resumeFailure(error, firstRead, firstEvidence) {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(
    `Resuming the model after a turn with no valid result failed: ${reason} (first turn raw output: ${firstEvidence?.absolutePath})`,
    { cause: readFailure(firstRead, firstEvidence?.absolutePath) }
  );
}

// Where the raw output was retained: the one turn's evidence file, or both turns' after a continuation.
function rawOutputEvidence(firstEvidence, finalEvidence) {
  if (!firstEvidence) return finalEvidence?.absolutePath;
  return `${firstEvidence.absolutePath} (first turn), ${finalEvidence?.absolutePath} (resumed turn)`;
}

// The parse error stays as `cause`; the message does not repeat it.
function parseJson(text, description, where = "") {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new Error(`${description} did not contain valid JSON${where}`, {
      cause,
    });
  }
}

// The temporary settings of an agent phase: shared by the model env and the preflight probe so they cannot drift.
// zsh puts heredoc files under TMPPREFIX (default /tmp/zsh), which Seatbelt denies, so TMPDIR alone is not enough.
function agentTempEnvironment(tempDirectory) {
  return { TMPDIR: tempDirectory, TMPPREFIX: join(tempDirectory, "zsh-") };
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function chmodIfPresent(path) {
  try {
    await chmod(path, 0o600);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function realpathOrOriginal(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error?.code === "ENOENT") return path;
    throw error;
  }
}
