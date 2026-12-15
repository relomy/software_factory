// The writer session's vocabulary, shared by the parent `coordinator/writer-session.ts` and its private modules.
// Private to `coordinator/writer-session.ts`, which re-exports it.
import type { Gh } from "../cli-dependencies.ts";

/** The writer identity a run records: how the writer was chosen and the login it acts as. Never the token. */
export type WriterIdentity =
  | { mode: "github-app"; login: string }
  | { mode: "explicit-credential"; login: string | null }
  | { mode: "gh-fallback"; login: string | null }
  | { mode: "none" };

export type WriterMode = WriterIdentity["mode"];

/** The guarded git access a publication pushes through (`github-app`): it stops every later call on a rejection. */
export interface WriterGitAccess {
  assertActive: (repositoryPath?: string) => void;
  reject: (detail?: unknown) => Error;
  signal: AbortSignal;
  env: Record<string, string>;
}

/** A writer identity that can write: every mode but `none`. */
export type ActiveWriterIdentity = Exclude<WriterIdentity, { mode: "none" }>;

interface WriterSessionBase {
  /** The command arguments with the writer flags consumed. */
  args: string[];
  /** A `gh` runner with the writer's token set (the ambient login for `gh-fallback` and `none`). */
  gh: Gh;
  /** The token first, then its `Authorization` header value and its decoded basic credential; empty without a token. */
  secrets: () => readonly string[];
}

/** The session of a run that writes nothing (`--no-writers`): reads through `gh`, and no factory accepts it. */
export interface NoWriterSession extends WriterSessionBase {
  mode: "none";
  identity: () => Promise<{ mode: "none" }>;
  /** Present so a reader can test for them on any session; a `none` session has neither. */
  gitAccess?: undefined;
  app?: undefined;
}

/** The GitHub write access a run holds while it runs: live for the run only, never recorded. */
export interface ActiveWriterSession extends WriterSessionBase {
  mode: Exclude<WriterMode, "none">;
  /** Resolved on first use and memoised once a login is known; no `gh` call at open in an attended mode. */
  identity: () => Promise<ActiveWriterIdentity>;
  /** The guarded git access for push, where the mode has one. */
  gitAccess?: WriterGitAccess;
  /** The verified scope and bot attribution (`github-app` only). */
  app?: { repository: string; slug: string; botId: number };
  /** The runner for a run's activity tracker, scoped to its resolved target (`github-app` only). */
  activityGh?: (target: { repo: string; issue: number }) => Gh;
}

/** Every session a run can hold; the GitHub factories take only the `ActiveWriterSession`. */
export type WriterSession = NoWriterSession | ActiveWriterSession;
