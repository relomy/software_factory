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
import type { Wait } from "./retry-delays.ts";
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

// The one place `FACTORY_WRITER_TOKEN` is read: an attended input only.
const WRITER_TOKEN_ENV = "FACTORY_WRITER_TOKEN";

// The usable attended token, or undefined when none was supplied (a blank value counts as none).
function attendedToken(value: string | undefined) {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

const WRITER_FLAGS: Record<string, keyof GithubAppFlags> = {
  __proto__: null as never,
  [WRITER_FLAG_NAMES.keyFile]: "keyFile",
  [WRITER_FLAG_NAMES.clientId]: "clientId",
  [WRITER_FLAG_NAMES.slug]: "slug",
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
  /** The App session's pause before it retries a GitHub 5xx; a real timer when absent. */
  wait?: Wait | undefined;
}

// The attended session: no `gh` call at open. The login resolves on the first `identity()` and is kept once known.
function openAttendedSession(
  remaining: string[],
  gh: Gh,
  token: string | undefined,
): WriterSession {
  if (remaining.includes("--no-writers"))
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

// Splits the host authentication flags and their values from a request line. A flag without a usable value is named in
// `missingValue` and the next argument is left in place. `openWriterSession` refuses such a line; a reader of the
// line that runs where it has not (the CLI's fallback run record) keeps the rest.
function splitWriterFlags(args: readonly string[]) {
  let unattended = false;
  let missingValue: string | undefined;
  const flags: GithubAppFlags = {};
  const remaining: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const name = WRITER_FLAGS[args[i] as string];
    if (args[i] === "--unattended") unattended = true;
    else if (name) {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) missingValue ??= args[i];
      else i++;
      flags[name] = value;
    } else remaining.push(args[i]!);
  }
  return { unattended, flags, remaining, missingValue };
}

// The arguments without the host authentication flags and their values, for a reader of the request line that runs
// where `openWriterSession` has not (the CLI's fallback run record).
export function withoutWriterFlags(args: readonly string[]) {
  return splitWriterFlags(args).remaining;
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
    wait,
  }: WriterSessionOptions,
): Promise<WriterSession> {
  const { unattended, flags, remaining, missingValue } = splitWriterFlags(args);
  if (missingValue) throw new Error(`${missingValue} requires a value`);
  preflight?.(remaining);
  if (unattended && remaining.includes("--no-writers"))
    throw new Error(
      "--unattended cannot be combined with --no-writers: an unattended run always writes as the GitHub App",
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
      attendedToken(env[WRITER_TOKEN_ENV]),
    );
  return openAppSession({
    args,
    remaining,
    app,
    refresh,
    forwardedRequest,
    gh,
    fetch: fetch!,
    stateDirectory,
    wait,
  });
}
