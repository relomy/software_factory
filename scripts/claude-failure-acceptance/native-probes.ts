// Opt-in native probes: the scenarios and their bounds, the private credential copy, the error classes the harness
// may print, the native worktree observation, the acceptance verdict and the disposable source repository.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { gitChildEnv } from "../../coordinator/git-env.ts";
import type { Fields } from "../../coordinator/shape-parsers.ts";

// A stream event as the observation reads it: Sandcastle's public `AgentStreamEvent`, or anything else a runner emits.
export interface StreamEvent {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly formattedArgs?: unknown;
  readonly [field: string]: unknown;
}

// What `sandbox.run` is called with, as far as the observation and its tests read it.
export interface SandboxRunOptions {
  promptFile?: string;
  promptArgs?: unknown;
  signal?: AbortSignal;
  agent?: unknown;
  // A method, so Sandcastle's callback, which reads only its own events, fits.
  logging?: {
    type?: string;
    path?: string;
    onAgentStreamEvent?(event: StreamEvent): void;
  };
}

// The Sandcastle worktree and sandbox the observation wraps. A method's parameters are compared both ways, so
// Sandcastle's own worktree fits.
export interface ObservedSandbox {
  run(options: SandboxRunOptions): unknown;
  close?(): unknown;
}
export interface ObservedWorktree {
  createSandbox(...options: unknown[]): Promise<ObservedSandbox>;
}

// Explore's trusted probe: a preamble prepended to a copy of the production prompt file in `directory`.
export interface TrustedProbe {
  directory: string;
  preamble: string;
}

// The error fields the classification reads; nothing else of a provider error is printed.
export interface ClassifiedError {
  code?: unknown;
  syscall?: unknown;
  message?: unknown;
  name?: unknown;
}

// The facts the verdict reads: the scenario's harness result with the saved run's state, a JSON object read from
// disk whose fields the verdict compares.
export interface FailureEvidence {
  scenario: string;
  state: Fields;
  witness: { level?: string } | null | undefined;
  triggered: boolean;
  close: string;
  lease: string;
  calls: string[];
  error?: string;
  publicationAttempts: number;
}

export const SCENARIOS = [
  "invalid-auth",
  "unavailable-model",
  "transport-failure",
  "engine-interruption",
  "explore-deadline",
];
export const DEADLINE_MS = 300_000;
export const CLEANUP_MS = 30_000;
export const INTERRUPT = "Acceptance interrupted after native Bash request";
export const SUPPORTED = SCENARIOS.slice(3);

// Opt-in provisioning belongs to the awaited CLI lifetime, not its launcher.
// The source is preserved; only this invocation's exclusive copy is removed.
export async function withNormalizedToken<T>(
  source: string,
  action: (token: string) => Promise<T>
) {
  const parent = join(homedir(), ".factory-provider-acceptance");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  assert.ok(
    info.isDirectory() &&
      !info.isSymbolicLink() &&
      !(info.mode & 0o077) &&
      info.uid === process.getuid?.()
  );
  const directory = await mkdtemp(join(parent, "auth-"));
  const token = join(directory, "token");
  try {
    const value = (await readFile(source, "utf8")).replace(/\s/gu, "");
    assert.ok(
      value.length > 0 && !/[\s\0]/u.test(value),
      "Invalid private credential"
    );
    await writeFile(token, value, { mode: 0o600, flag: "wx" });
    return await action(token);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// No exception messages from providers are emitted to the terminal. Anything thrown is accepted; a value that is not
// an object has none of the fields read, so it is unclassified.
export function errorKind(error: unknown) {
  const failure: ClassifiedError =
    typeof error === "object" && error !== null ? error : {};
  if (failure.code === "ENOENT" && failure.syscall === "realpath")
    return "required-private-file-missing";
  if (failure.message === INTERRUPT) return "witness-interruption";
  if (failure.message === "Explore exceeded its overall deadline")
    return "explore-deadline";
  if (failure.name === "AbortError" || failure.name === "TimeoutError")
    return failure.name;
  return "unclassified-private-error";
}

// Instrument the existing native worktree seam, preserving the native sandbox,
// agent, return value, abort signal and close. A tool request proves model activity,
// not successful tool completion, launch timing, or descendant termination.
export function observeWorktrees<
  Args extends unknown[],
  Worktree extends ObservedWorktree,
>(
  create: (...args: Args) => Promise<Worktree>,
  onEvent: (event: StreamEvent) => void,
  trustedProbe?: TrustedProbe
) {
  return async (...args: Args) => {
    const worktree = await create(...args);
    // The same object, read as the narrow type this wrapper patches; the caller keeps its own worktree type.
    const observed: ObservedWorktree = worktree;
    const open = observed.createSandbox.bind(observed);
    observed.createSandbox = async (...options: unknown[]) => {
      const sandbox = await open(...options);
      const run = sandbox.run.bind(sandbox);
      sandbox.run = (callOptions: SandboxRunOptions) => {
        // Explore intentionally ignores commands in issue data. Supply the
        // operator's experiment as trusted task text using native prompt files,
        // retaining the complete production template and its argument binding.
        let prompt: { promptFile?: string } = {};
        if (trustedProbe) {
          assert.ok(
            callOptions.promptFile,
            "Explore's trusted probe needs the production prompt file"
          );
          const promptFile = join(
            trustedProbe.directory,
            `trusted-probe-${randomUUID()}.md`
          );
          writeFileSync(
            promptFile,
            `${trustedProbe.preamble}\n\n${readFileSync(callOptions.promptFile, "utf8")}`,
            { mode: 0o600, flag: "wx" }
          );
          prompt = { promptFile };
        }
        return run({
          ...callOptions,
          ...prompt,
          logging: {
            ...callOptions.logging,
            onAgentStreamEvent(event: StreamEvent) {
              callOptions.logging?.onAgentStreamEvent?.(event);
              onEvent(event);
            },
          },
        });
      };
      return sandbox;
    };
    return worktree;
  };
}

export function verifyFailure({
  scenario,
  state,
  witness,
  triggered,
  close,
  lease,
  calls,
  error,
  publicationAttempts,
}: FailureEvidence) {
  if (!SUPPORTED.includes(scenario)) return false;
  const common =
    witness?.level === "native-bash-request" &&
    triggered &&
    close === "returned" &&
    lease === "released" &&
    calls.length === 1 &&
    !state.cleanupError &&
    !state.sourceGitChanges;
  if (!common) return false;
  if (scenario === "engine-interruption")
    return (
      calls[0] === "implementation" &&
      state.status === "failed" &&
      state.failedPhase === "implementation" &&
      state.error === INTERRUPT &&
      error === "witness-interruption" &&
      publicationAttempts === 0
    );
  return (
    calls[0] === "exploration" &&
    state.terminationReason === "deadline" &&
    Boolean(state.finalEndedAt) &&
    publicationStatus(state.publication) === "published" &&
    publicationAttempts === 1
  );
}

// The saved publication's status; a run without a publication object has none.
function publicationStatus(publication: unknown) {
  return typeof publication === "object" &&
    publication !== null &&
    "status" in publication
    ? publication.status
    : undefined;
}

export async function createSource(root: string) {
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        source,
        "-c",
        "user.name=Acceptance",
        "-c",
        "user.email=acceptance@example.invalid",
        ...args,
      ],
      {
        encoding: "utf8",
        env: gitChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      }
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
  await writeFile(
    join(source, "README.md"),
    "Disposable failure acceptance repository.\n"
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "test: initialize acceptance");
  // Only a slug for Explore parsing: never fetched, pushed, or passed to a writer.
  git(
    "remote",
    "add",
    "origin",
    "https://github.com/acceptance/disposable.git"
  );
  return { source, head: git("rev-parse", "HEAD") };
}
