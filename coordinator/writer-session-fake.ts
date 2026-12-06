// A fake writer session for tests, beside the fake GitHub App (`github-app-fake.ts`): the session a run would hold in
// the given mode, with no key file, no App call and no checkout. `gh` is the recording runner it binds the token to.
import type { Gh } from "./cli-dependencies.ts";
import type {
  WriterGitAccess,
  WriterIdentity,
  WriterMode,
  WriterSession,
} from "./writer-session.ts";

export interface FakeWriterSessionOptions {
  mode: WriterMode;
  /** The runner the session's `gh` wraps; by default it answers every call with an empty string. */
  gh?: Gh;
  /** The writer's token, for the modes that have one. */
  token?: string;
  /** The login an attended mode resolves, and the bot's slug for `github-app`. */
  login?: string;
  args?: string[];
}

export function fakeWriterSession({
  mode,
  gh = async () => "",
  token = "fake-writer-token",
  login = "fake-writer",
  args = [],
}: FakeWriterSessionOptions): WriterSession {
  const hasToken = mode === "github-app" || mode === "explicit-credential";
  const identity: WriterIdentity =
    mode === "none"
      ? { mode }
      : mode === "github-app"
        ? { mode, login: `${login}[bot]` }
        : { mode, login };
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const gitAccess: WriterGitAccess | undefined =
    mode === "github-app"
      ? {
          assertActive: () => undefined,
          reject: (detail?: unknown) =>
            new Error(typeof detail === "string" ? detail : "rejected"),
          signal: new AbortController().signal,
          env: { GIT_CONFIG_VALUE_2: `Authorization: Basic ${basic}` },
        }
      : undefined;
  return {
    args,
    mode,
    identity: () => Promise.resolve(identity),
    gh: hasToken
      ? (commandArgs, options = {}) =>
          gh(commandArgs, {
            ...options,
            env: { ...options.env, GH_TOKEN: token },
          })
      : gh,
    ...(gitAccess ? { gitAccess } : {}),
    ...(mode === "github-app"
      ? { app: { repository: "example/fixture", slug: login, botId: 1 } }
      : {}),
    secrets: () =>
      hasToken ? [token, `Basic ${basic}`, `x-access-token:${token}`] : [],
  };
}
