// The writer session: the GitHub write access a run holds while it runs, decided once when the run opens it. The App
// flags give `github-app`; attended `FACTORY_WRITER_TOKEN` gives `explicit-credential`; attended `--no-writers` gives
// `none`; otherwise `gh-fallback`. The session is live for the run only and is never recorded.
import type { Gh } from "./cli-dependencies.ts";
import {
  githubAppSettings,
  APP_NOT_INSTALLED,
  mintInstallationToken,
  parseAppKey,
  type Fetch,
  type GithubAppFlags,
} from "./writer-session/github-app.ts";
import {
  WRITER_FLAG_NAMES,
  openAppSession,
  secretsOf,
} from "./writer-session/app-session.ts";
import { isSandboxReadable } from "./writer-session/sandbox-read-roots.ts";
import {
  parseSavedWriterIdentity,
  type SavedWriterIdentity,
} from "./writer-session/saved-identity.ts";
import type {
  ActiveWriterIdentity,
  ActiveWriterSession,
  NoWriterSession,
  WriterGitAccess,
  WriterIdentity,
  WriterMode,
  WriterSession,
} from "./writer-session/types.ts";

export type {
  ActiveWriterIdentity,
  ActiveWriterSession,
  NoWriterSession,
  WriterGitAccess,
  WriterIdentity,
  WriterMode,
  WriterSession,
};
export { isSandboxReadable, parseSavedWriterIdentity };
export type { SavedWriterIdentity };
// The onboarding command's read-only installation lookup (`scripts/onboard.ts`) mints through the same code.
export { APP_NOT_INSTALLED, mintInstallationToken, parseAppKey };

export const WRITER_TOKEN_ENV = "FACTORY_WRITER_TOKEN";

// Returns the usable token (string or `{ token }`), or undefined when none was supplied.
export function credentialToken(credential: unknown) {
  const token =
    typeof credential === "string"
      ? credential
      : (credential as { token?: unknown } | null | undefined)?.token;
  return typeof token === "string" && token.trim() !== "" ? token : undefined;
}

// A missing credential fails closed unless the caller opts in with `allowGhFallback` (operator decision
// 2026-11-09: issue #1 deferred, so production wiring falls back to the current `gh` identity and records it).
// Returns the token, or null when the explicit fallback applies.
export function requireWriterCredential(
  credential: unknown,
  { allowGhFallback = false } = {}
) {
  const token = credentialToken(credential);
  if (token) return token;
  if (allowGhFallback) return null;
  throw new Error(
    "GitHub writes require an explicit scoped credential unless the gh fallback is explicitly allowed"
  );
}

const WRITER_FLAGS: Record<string, keyof GithubAppFlags> = {
  __proto__: null as never,
  [WRITER_FLAG_NAMES[0]!]: "keyFile",
  [WRITER_FLAG_NAMES[1]!]: "clientId",
  [WRITER_FLAG_NAMES[2]!]: "slug",
};

/**
 * `refresh` is the checkout refresh's read-only session (`openRefreshSession`): `args` hold no command, and the
 * permissions are Contents read only. No command line reaches it. `env` is the attended input: only
 * `FACTORY_WRITER_TOKEN` is read from it.
 */
export interface WriterSessionOptions {
  gh: Gh;
  stateDirectory: string;
  preflight?: ((args: string[]) => void) | undefined;
  fetch?: Fetch | undefined;
  forwardedRequest?: boolean | undefined;
  refresh?: boolean | undefined;
  env?: Record<string, string | undefined> | undefined;
}

// The attended session: no `gh` call at open. The login resolves on the first `identity()` and is kept once known.
function openAttendedSession(
  remaining: string[],
  gh: Gh,
  token: string | undefined
): WriterSession {
  if (!token && remaining.includes("--no-writers"))
    return {
      args: remaining,
      mode: "none",
      identity: () => Promise.resolve({ mode: "none" }),
      gh,
      secrets: () => [],
    };
  const mode = token ? "explicit-credential" : "gh-fallback";
  const bound: Gh = token
    ? (args, options = {}) =>
        gh(args, { ...options, env: { ...options.env, GH_TOKEN: token } })
    : gh;
  let resolved: ActiveWriterIdentity | undefined;
  const identity = async (): Promise<ActiveWriterIdentity> => {
    if (resolved) return resolved;
    let login: string | null = null;
    try {
      login = (await bound(["api", "user", "--jq", ".login"])).trim() || null;
    } catch {
      login = null;
    }
    const found: ActiveWriterIdentity = { mode, login };
    if (login) resolved = found;
    return found;
  };
  return {
    args: remaining,
    mode,
    identity,
    gh: bound,
    secrets: () => (token ? secretsOf(token) : []),
  };
}

// Consume host authentication flags before command parsing. Neither the key path nor the token belongs in
// runner options, saved execution configuration, or workflow environment variables. Unattended execution writes as
// the GitHub App (whose API requires an injected `fetch`); attended execution takes no writer flags and keeps
// `FACTORY_WRITER_TOKEN` or the operator's `gh` login.
export async function openWriterSession(
  args: string[],
  {
    gh,
    stateDirectory,
    preflight,
    fetch,
    forwardedRequest,
    refresh,
    env = process.env,
  }: WriterSessionOptions
): Promise<WriterSession> {
  let unattended = false;
  const flags: GithubAppFlags = {};
  const remaining: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const name = WRITER_FLAGS[args[i] as string];
    if (args[i] === "--unattended") unattended = true;
    else if (name) {
      flags[name] = args[++i];
      if (!flags[name] || flags[name].startsWith("--"))
        throw new Error(`${args[i - 1]} requires a value`);
    } else remaining.push(args[i]!);
  }
  preflight?.(remaining);
  if (unattended && remaining.includes("--no-writers"))
    throw new Error(
      "--unattended cannot be combined with --no-writers: an unattended run always writes as the GitHub App"
    );
  const app = githubAppSettings(flags, args[0], unattended, {
    forwardedRequest,
    refresh,
  });
  if (app && !fetch)
    throw new Error("The GitHub App writer requires an injected fetch");
  if (!unattended)
    return openAttendedSession(
      remaining,
      gh,
      credentialToken(env[WRITER_TOKEN_ENV])
    );
  return openAppSession({
    args,
    remaining,
    app,
    refresh,
    gh,
    fetch: fetch!,
    stateDirectory,
  });
}
