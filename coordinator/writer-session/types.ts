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

/** The GitHub write access a run holds while it runs: live for the run only, never recorded. */
export interface WriterSession {
  /** The command arguments with the writer flags consumed. */
  args: string[];
  mode: WriterMode;
  /** Resolved on first use and memoised once a login is known; no `gh` call at open in an attended mode. */
  identity: () => Promise<WriterIdentity>;
  /** A `gh` runner with the writer's token set (the ambient login for `gh-fallback` and `none`). */
  gh: Gh;
  /** The guarded git access for push, where the mode has one. */
  gitAccess?: WriterGitAccess;
  /** The verified scope and bot attribution (`github-app` only). */
  app?: { repository: string; slug: string; botId: number };
  /** The token first, then its `Authorization` header value and its decoded basic credential; empty without a token. */
  secrets: () => readonly string[];
}
