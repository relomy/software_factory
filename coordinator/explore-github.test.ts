// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
import { createExploreGithub } from "./explore.ts";
import { exploreFixture } from "./fixtures/explore.mjs";
import { fakeWriterSession } from "./writer-session-fake.ts";

interface GhCallOptions {
  env?: Record<string, string>;
  input?: string;
}

interface GhCall {
  args: string[];
  options: GhCallOptions;
}

interface SavedExploreRun {
  writerIdentity: unknown;
  report: string;
  publication: { status: string };
}

type GithubOptions = Parameters<typeof createExploreGithub>[0];

test("GitHub adapter loads all pages and publishes issue text as stdin using the recorded writer credential", async () => {
  const calls: GhCall[] = [];
  const gh = async (args: string[], options: GhCallOptions = {}) => {
    calls.push({ args, options });
    assert.equal(options.env!.GH_TOKEN, "fixture-secret");
    if (args[1] === "user") return "fixture-writer";
    if (args.includes("--paginate"))
      return JSON.stringify([[{ body: "First" }], [{ body: "Last" }]]);
    if (args.includes("POST")) return '{"id":10}';
    return '{"number":9,"title":"Question","body":"Data"}';
  };
  const session = fakeWriterSession({
    mode: "explicit-credential",
    token: "fixture-secret",
    gh,
  });
  const github = await createExploreGithub({
    repo: "owner/project",
    env: { FACTORY_WRITER_TOKEN: session.secrets()[0] },
    gh: session.gh,
  });
  assert.deepEqual(github.identity, {
    mode: "explicit-credential",
    login: "fixture-writer",
  });
  assert.equal((await github.getIssue(9)).number, 9);
  assert.deepEqual(await github.listComments(9), [
    { body: "First" },
    { body: "Last" },
  ]);
  await github.createComment(9, "$(bad) `data`");
  const write = calls.at(-1)!;
  assert.equal(write.options.input, '{"body":"$(bad) `data`"}');
  assert.ok(!write.args.includes("$(bad) `data`"));
});

test("a transient writer lookup failure still publishes an attributed report", async (t) => {
  const f = await exploreFixture(t);
  let lookups = 0;
  const dependencies = {
    ...f.dependencies,
    createExploreGithub: (options: GithubOptions) =>
      createExploreGithub({
        ...options,
        env: {},
        gh: async (args: string[], callOptions?: GhCallOptions) => {
          if (args[1] === "user") {
            if (++lookups === 1) throw new Error("Temporary identity failure");
            return "actual-writer";
          }
          if (args.includes("POST")) {
            f.published.push(
              (JSON.parse(callOptions!.input!) as { body: string }).body
            );
            return JSON.stringify({
              id: 123,
              user: { login: "actual-writer" },
            });
          }
          if (args.includes("--paginate")) return "[[]]";
          return JSON.stringify({ number: 9, title: "Question", body: "Data" });
        },
      }),
  };
  assert.equal(await main(f.args, dependencies), 0);
  const state = (await f.saved()) as SavedExploreRun;
  assert.deepEqual(state.writerIdentity, {
    mode: "gh-fallback",
    login: "actual-writer",
  });
  assert.match(f.published[0] as string, /Writer: .*"login":"actual-writer"/);
  assert.equal(state.report, f.published[0]);
  assert.equal(state.publication.status, "published");
});

test("an unavailable writer identity prevents unattributed publication", async (t) => {
  const f = await exploreFixture(t);
  const dependencies = {
    ...f.dependencies,
    createExploreGithub: (options: GithubOptions) =>
      createExploreGithub({
        ...options,
        env: {},
        gh: async (args: string[]) => {
          assert.equal(args[1], "user");
          throw new Error("Identity unavailable");
        },
      }),
  };
  assert.equal(await main(f.args, dependencies), 1);
  assert.equal(f.tasks.length, 0);
  assert.equal(f.published.length, 0);
  assert.equal(
    ((await f.saved()) as SavedExploreRun).publication.status,
    "not-published"
  );
});
