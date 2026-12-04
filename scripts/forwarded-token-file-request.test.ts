// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openWriterSession } from "../coordinator/cli.ts";
import {
  SYNTHETIC_WRITER_TOKEN,
  writerFixture,
} from "../coordinator/writer-access-fixtures.ts";
import { prepareForwardedRequest } from "./forwarded-request.ts";

const repository = "relomy/dk_dashboard";
const endpoint = `repos/${repository}/issues/5`;
const label = "agent:implement";

async function request(t: TestContext, login = "relomy") {
  const f = await writerFixture(t);
  const calls: string[][] = [];
  const run = (
    tokenFile: string | undefined = f.tokenFile,
    overrides: NodeJS.ProcessEnv = {}
  ) =>
    prepareForwardedRequest(
      {
        NUMBER: "5",
        LABEL_EVENT_ID: "41",
        TARGET_REPO: repository,
        OPERATION: "implement",
        HOME: join(f.root, "home"),
        FORWARDED_WRITER_TOKEN_FILE: tokenFile,
        FACTORY_CODEX_HOME: f.root,
        ...overrides,
      },
      (args, sessionOptions) => {
        assert.deepEqual(args.slice(-2), ["--writer-token-file", f.tokenFile]);
        return openWriterSession(args, {
          ...sessionOptions,
          gh: async (argv, options) => {
            assert.ok(options?.env?.GH_TOKEN === SYNTHETIC_WRITER_TOKEN);
            calls.push(argv);
            const [, path] = argv;
            if (path === "user") return `${login}\n`;
            if (path === endpoint)
              return JSON.stringify({
                state: "open",
                labels: [{ name: label }],
              });
            if (path === `${endpoint}/events`)
              return JSON.stringify([
                [
                  {
                    id: 41,
                    event: "labeled",
                    created_at: "2026-12-03T00:00:00Z",
                    actor: { login: "relomy" },
                    label: { name: label },
                  },
                ],
              ]);
            if (
              path === `${endpoint}/labels/${label}` &&
              argv.includes("DELETE")
            )
              return "";
            assert.fail("Unexpected Dashboard request command");
          },
        });
      },
      async () => {
        calls.push(["prepare"]);
      }
    );
  return { calls, run };
}

for (const [kind, path] of [
  ["empty", ""],
  ["relative", "relative/writer"],
])
  test(`Dashboard rejects a writer token path that is ${kind} before opening a session`, async (t) => {
    const { calls, run } = await request(t);
    await assert.rejects(
      run(path),
      /Set the writer token file.*absolute path/u
    );
    assert.deepEqual(calls, []);
  });

for (const [overrides, message] of [
  [{ HOME: undefined }, /home directory must be an absolute path/u],
  [{ HOME: "relative/home" }, /home directory must be an absolute path/u],
  [{ FACTORY_CODEX_HOME: undefined }, /Set the Codex home directory/u],
] as const)
  test(`Dashboard refuses ${Object.keys(overrides).join()}=${String(Object.values(overrides)[0])} before opening a session`, async (t) => {
    const { calls, run } = await request(t);
    await assert.rejects(run(undefined, overrides), message);
    assert.deepEqual(calls, []);
  });

test("Dashboard checks the token-file owner's login before consuming an owner label", async (t) => {
  const { calls, run } = await request(t);
  assert.equal(await run(), true);
  const reads = [
    ["api", endpoint],
    ["api", `${endpoint}/events`, "--paginate", "--slurp"],
  ];
  assert.deepEqual(calls, [
    ["api", "user", "--jq", ".login"],
    ...reads,
    ["prepare"],
    ...reads,
    ["api", `${endpoint}/labels/${label}`, "--method", "DELETE"],
  ]);
});

test("Dashboard refuses a token file belonging to someone other than the owner", async (t) => {
  const { calls, run } = await request(t, "another-actor");
  await assert.rejects(
    run(),
    /credential must belong to the repository owner/u
  );
  assert.deepEqual(calls, [["api", "user", "--jq", ".login"]]);
});
