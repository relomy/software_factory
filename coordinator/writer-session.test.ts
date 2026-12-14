// The writer session at its one seam, `openWriterSession`, over the fake GitHub App (`github-app-fake.ts`) and a fake
// `gh` runner: one row per mode for the identity, the environment of a `gh` call, the guarded git access and the
// secrets, and the lazy attended identity. The App source's refusals are in `writer-session-github-app*.test.ts`.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
import { openWriterSession } from "./writer-session.ts";
import { appFixture } from "./writer-session-fixtures.ts";

const ATTENDED_TOKEN = "attended-explicit-token";
const AMBIENT_TOKEN_CLEARED = {
  GH_DEBUG: "api",
  GITHUB_TOKEN: "",
  GH_ENTERPRISE_TOKEN: "",
  GITHUB_ENTERPRISE_TOKEN: "",
};

async function openMode(
  t: Parameters<typeof appFixture>[0],
  mode: "github-app" | "explicit-credential" | "gh-fallback" | "none",
) {
  const f = await appFixture(t);
  const attendedArgs = ["run", "--repo", f.repo, "--issue", "1"];
  const calls: { args: string[]; env?: Record<string, string> }[] = [];
  const gh = async (
    args: string[],
    { env }: { env?: Record<string, string> } = {},
  ) => {
    calls.push({ args, env });
    return "octo\n";
  };
  const options = { gh, stateDirectory: f.state, fetch: f.app.fetch };
  const session =
    mode === "github-app"
      ? await openWriterSession(f.request("run"), options)
      : await openWriterSession(
          mode === "none" ? [...attendedArgs, "--no-writers"] : attendedArgs,
          {
            ...options,
            env:
              mode === "explicit-credential"
                ? { FACTORY_WRITER_TOKEN: ATTENDED_TOKEN }
                : {},
          },
        );
  return { f, session, calls };
}

const basic = (token: string) =>
  Buffer.from(`x-access-token:${token}`).toString("base64");

test("a github-app session mints at open, carries the token and clears the ambient token variables, has git access and lists its secrets", async (t) => {
  const { f, session, calls } = await openMode(t, "github-app");
  const [token] = f.app.tokens;
  assert.deepEqual(await session.identity(), {
    mode: "github-app",
    login: "factory-fixture[bot]",
  });
  await session.gh(["api", "repos/example/fixture/issues/1"]);
  assert.deepEqual(calls.at(-1)!.env, {
    GH_TOKEN: token,
    ...AMBIENT_TOKEN_CLEARED,
  });
  assert.ok(session.gitAccess);
  assert.deepEqual(session.secrets(), [
    token,
    `Basic ${basic(token!)}`,
    `x-access-token:${token}`,
  ]);
});

test("an explicit-credential session sets GH_TOKEN on a gh call, has no git access and lists its secrets", async (t) => {
  const { session, calls } = await openMode(t, "explicit-credential");
  assert.deepEqual(await session.identity(), {
    mode: "explicit-credential",
    login: "octo",
  });
  await session.gh(["api", "repos/example/fixture/issues/1"]);
  assert.deepEqual(calls.at(-1)!.env, { GH_TOKEN: ATTENDED_TOKEN });
  assert.equal(session.gitAccess, undefined);
  assert.deepEqual(session.secrets(), [
    ATTENDED_TOKEN,
    `Basic ${basic(ATTENDED_TOKEN)}`,
    `x-access-token:${ATTENDED_TOKEN}`,
  ]);
});

test("a gh-fallback session adds no environment to a gh call, has no git access and no secrets", async (t) => {
  const { session, calls } = await openMode(t, "gh-fallback");
  assert.deepEqual(await session.identity(), {
    mode: "gh-fallback",
    login: "octo",
  });
  await session.gh(["api", "repos/example/fixture/issues/1"]);
  assert.equal(calls.at(-1)!.env, undefined);
  assert.equal(session.gitAccess, undefined);
  assert.deepEqual(session.secrets(), []);
});

test("a none session reports no login, adds no environment to a gh call, has no git access and no secrets", async (t) => {
  const { session, calls } = await openMode(t, "none");
  assert.deepEqual(await session.identity(), { mode: "none" });
  assert.equal(calls.length, 0);
  await session.gh(["api", "repos/example/fixture/issues/1"]);
  assert.equal(calls.at(-1)!.env, undefined);
  assert.equal(session.gitAccess, undefined);
  assert.deepEqual(session.secrets(), []);
});

for (const mode of ["explicit-credential", "gh-fallback"] as const)
  test(`an attended ${mode} session opens with no gh call; the first identity() makes one and later calls none`, async (t) => {
    const { session, calls } = await openMode(t, mode);
    assert.equal(calls.length, 0);
    const first = await session.identity();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.args, ["api", "user", "--jq", ".login"]);
    assert.deepEqual(await session.identity(), first);
    assert.equal(calls.length, 1);
  });

test("an attended identity whose login lookup fails reports no login and is looked up again on the next call", async (t) => {
  const f = await appFixture(t);
  const lookups: string[][] = [];
  const answers = [new Error("offline"), "octo\n"];
  const session = await openWriterSession(["run", "--repo", f.repo], {
    stateDirectory: f.state,
    env: {},
    gh: async (args) => {
      lookups.push(args);
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  assert.deepEqual(await session.identity(), {
    mode: "gh-fallback",
    login: null,
  });
  assert.deepEqual(await session.identity(), {
    mode: "gh-fallback",
    login: "octo",
  });
  assert.deepEqual(await session.identity(), {
    mode: "gh-fallback",
    login: "octo",
  });
  assert.equal(lookups.length, 2);
});

test("a blank FACTORY_WRITER_TOKEN is no token: the session is the gh fallback", async (t) => {
  const f = await appFixture(t);
  const session = await openWriterSession(["run", "--repo", f.repo], {
    gh: async () => "octo\n",
    stateDirectory: f.state,
    env: { FACTORY_WRITER_TOKEN: "  \n" },
  });
  assert.equal(session.mode, "gh-fallback");
  assert.deepEqual(session.secrets(), []);
});

test("attended --no-writers wins over FACTORY_WRITER_TOKEN: the session is none with no secrets and no gh call", async (t) => {
  const f = await appFixture(t);
  const calls: string[][] = [];
  const session = await openWriterSession(
    ["run", "--repo", f.repo, "--issue", "1", "--no-writers"],
    {
      gh: async (args) => {
        calls.push(args);
        return "octo\n";
      },
      stateDirectory: f.state,
      env: { FACTORY_WRITER_TOKEN: ATTENDED_TOKEN },
    },
  );
  assert.equal(session.mode, "none");
  assert.deepEqual(await session.identity(), { mode: "none" });
  assert.deepEqual(session.secrets(), []);
  assert.equal(calls.length, 0);
});

const REFUSAL = /--unattended cannot be combined with --no-writers/u;

test("opening a session refuses --unattended --no-writers with the App flags before any gh call or fetch to the App", async (t) => {
  const f = await appFixture(t);
  await assert.rejects(
    f.access([...f.request("run"), "--no-writers"]),
    REFUSAL,
  );
  assert.equal(f.calls.length, 0);
  assert.equal(f.app.requests.length, 0);
});

test("the CLI refuses run --implement-from-main --no-writers --unattended with the App flags before any gh call or fetch to the App", async (t) => {
  const f = await appFixture(t);
  await assert.rejects(
    main([...f.request("run"), "--implement-from-main", "--no-writers"], {
      gh: f.gh,
      fetch: f.app.fetch,
    }),
    REFUSAL,
  );
  assert.equal(f.calls.length, 0);
  assert.equal(f.app.requests.length, 0);
});
