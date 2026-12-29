// The Explore command entry with the production GitHub adapter over a fake `gh` and, for the GitHub App writer, a
// fake GitHub App API: which credential reaches `gh`, which identity is saved, printed and posted, and which
// failures stop the run before any GitHub write.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { main } from "./cli.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import { linkedContext } from "./explore-fixtures.ts";
import { exploreFixture, publishArgs } from "./explore-publish-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import { fakeGithubApp, type FakeGithubAppOptions } from "./github-app-fake.ts";
import { privateDirectory } from "./writer-session-fixtures.ts";

interface GhCall {
  args: string[];
  env?: Record<string, string>;
  input?: string;
}

const postedBody = (call: GhCall) =>
  (JSON.parse(call.input!) as { body: string }).body;

// A fake `gh` for one Explore issue: the issue, its comments, the posted report and the writer login. The first
// `failPosts` report posts return no comment id, an unconfirmed publication that is not a transport failure.
function fakeExploreGh(
  repo: string,
  login: string,
  {
    failPosts = 0,
    body = "Why?",
    refuse = {},
  }: {
    failPosts?: number;
    body?: string;
    // The HTTP status a read of each endpoint fails with, as `gh api` fails.
    refuse?: Record<string, number>;
  } = {},
) {
  const calls: GhCall[] = [];
  const gh = async (
    args: string[],
    options: { env?: Record<string, string>; input?: string } = {},
  ) => {
    calls.push({ args, env: options.env, input: options.input });
    if (args[1] === "user") return login;
    const refused = refuse[args[1]!];
    if (refused !== undefined)
      throw Object.assign(new Error(`HTTP ${refused}`), {
        status: refused,
        exitCode: 1,
      });
    if (/^repos\/owner\/project\/issues\/1[01]$/u.test(args[1] ?? ""))
      return JSON.stringify({
        number: Number(args[1]?.split("/").at(-1)),
        title: "Linked",
        body: "Linked text",
        comments: 0,
        user: { login: "operator" },
        author_association: "OWNER",
      });
    if (args.includes("POST")) {
      if (failPosts-- > 0) return "{}";
      if (args[3] === `repos/${repo}/issues`)
        return JSON.stringify({ number: 41 });
      return JSON.stringify({ id: 501 });
    }
    if (args.includes("--paginate")) return JSON.stringify([[]]);
    if (args.includes("PUT")) return "";
    if (args.includes("PATCH") && args[3] === `repos/${repo}/issues/9`)
      return JSON.stringify({ state: "closed" });
    if (args[1] === `repos/${repo}/issues/9`)
      return JSON.stringify({
        number: 9,
        title: "Parser",
        body,
        comments: 0,
        user: { login: "operator" },
        author_association: "OWNER",
      });
    throw new Error(`unexpected gh call ${args.join(" ")}`);
  };
  return { gh, calls };
}

test("an attended Explore with no writer configuration posts as the operator's gh login", async (t) => {
  const f = await exploreFixture(t);
  const { gh, calls } = fakeExploreGh("owner/project", "operator");
  // Attended Explore builds the production adapter over the session, whose runner is the `gh` main is given.
  const { createExploreGithub: _fixtureAdapter, ...production } =
    f.dependencies;
  assert.equal(await main(f.args, { ...production, gh }), 0);
  const saved = await f.saved();
  assert.deepEqual(saved.writerIdentity, {
    mode: "gh-fallback",
    login: "operator",
  });
  assert.equal(saved.publication.status, "published");
  assert.ok(calls.some((call) => call.args[1] === "user"));
  assert.ok(calls.every((call) => call.env?.GH_TOKEN === undefined));
  const posted = calls.find((call) => call.args.includes("POST"))!;
  assert.match(postedBody(posted), /Writer: operator \(gh-fallback\)/u);
});

type PhaseRunnerFactory = NonNullable<MainDependencies["createPhaseRunner"]>;

// An Explore fixture whose run writes as a fake GitHub App installed on `owner/project`, through the production
// adapter that `main` binds to the writer session. `sandbox` records what reached the phase runner.
async function appExplore(
  t: TestContext,
  options: FakeGithubAppOptions = { installedOn: ["owner/project"] },
  gh = fakeExploreGh("owner/project", "not-the-writer"),
) {
  const f = await exploreFixture(t);
  const app = fakeGithubApp(options);
  const keyFile = await app.writeKey(await privateDirectory(t));
  const appArgs = [
    "--unattended",
    "--writer-app-key-file",
    keyFile,
    "--writer-app-client-id",
    app.clientId,
    "--writer-app-slug",
    app.slug,
  ];
  const sandbox: unknown[] = [];
  const createPhaseRunner: PhaseRunnerFactory = (...args) => {
    sandbox.push(args);
    return f.dependencies.createPhaseRunner!(...args);
  };
  const { createExploreGithub: _fixtureAdapter, ...production } =
    f.dependencies;
  const dependencies: MainDependencies = {
    ...production,
    createPhaseRunner,
    gh: gh.gh,
    fetch: app.fetch,
  };
  const output: string[] = [];
  const log = console.log;
  console.log = (line: string) => output.push(line);
  t.after(() => {
    console.log = log;
  });
  const statePath = async () =>
    join(
      f.args[f.args.indexOf("--state-dir") + 1]!,
      `${(await f.saved()).runId}.json`,
    );
  // Every value that must stay on the host: the minted tokens, the App JWTs and the key.
  const secrets = () => [
    ...app.tokens,
    ...app.jwts,
    app.keyPem.split("\n")[1]!,
  ];
  return {
    ...f,
    app,
    keyFile,
    appArgs,
    gh,
    sandbox,
    dependencies,
    output,
    statePath,
    secrets,
  };
}

test("an unattended Explore writes as the App's bot and records github-app without any credential", async (t) => {
  const f = await appExplore(t);
  assert.equal(await main([...f.args, ...f.appArgs], f.dependencies), 0);
  const saved = await f.saved();
  const identity = { mode: "github-app", login: "factory-fixture[bot]" };
  assert.deepEqual(saved.writerIdentity, identity);
  assert.equal(saved.publication.status, "published");
  assert.deepEqual(f.app.violations, []);
  assert.equal(f.app.tokens.length, 1);
  assert.ok(!f.gh.calls.some((call) => call.args[1] === "user"));
  assert.ok(f.gh.calls.every((call) => call.env?.GH_TOKEN === f.app.tokens[0]));
  const posted = f.gh.calls.find((call) => call.args.includes("POST"))!;
  assert.match(
    postedBody(posted),
    /Writer: factory-fixture\[bot\] \(github-app\)/u,
  );
  assert.deepEqual(
    (JSON.parse(f.output.join("\n")) as { writerIdentity: unknown })
      .writerIdentity,
    identity,
  );
  const state = await readFile(await f.statePath(), "utf8");
  for (const secret of [...f.secrets(), f.keyFile]) {
    assert.ok(!state.includes(secret));
    assert.ok(!f.output.join("\n").includes(secret));
    assert.ok(!JSON.stringify(f.sandbox).includes(secret));
    assert.ok(
      f.gh.calls.every((call) => !call.args.join(" ").includes(secret)),
    );
  }
});

test("an unattended architecture review files its candidate and closes the review issue with the App's token, after the report", async (t) => {
  const f = await appExplore(
    t,
    undefined,
    fakeExploreGh("owner/project", "not-the-writer", {
      body: "Filed by factory_ops job `weekly-review` · Explore prompt: `architecture-review`",
    }),
  );
  f.dependencies.createPhaseRunner = async () => ({
    async run() {
      return {
        ...report,
        areasExamined: ["Parser"],
        candidates: [
          {
            title: "Deepen the parser",
            problemAndEvidence: "Two callers repeat it.",
            options: [
              { option: "Merge", tradeOffs: "Larger" },
              { option: "Wrap", tradeOffs: "Another layer" },
            ],
            openQuestions: "Which owns errors?",
          },
        ],
      };
    },
  });
  assert.equal(await main([...f.args, ...f.appArgs], f.dependencies), 0);
  const posts = f.gh.calls.filter((call) => call.args.includes("POST"));
  assert.deepEqual(
    posts.map((call) => call.args[3]),
    ["repos/owner/project/issues/9/comments", "repos/owner/project/issues"],
  );
  assert.equal(posts[1]!.env?.GH_TOKEN, f.app.tokens[0]);
  assert.deepEqual(
    (JSON.parse(posts[1]!.input!) as { labels: string[] }).labels,
    ["needs-triage", "architecture"],
  );
  const close = f.gh.calls.findIndex((call) => call.args.includes("PATCH"));
  assert.ok(close > f.gh.calls.indexOf(posts[1]!));
  assert.equal(f.gh.calls[close]!.env?.GH_TOKEN, f.app.tokens[0]);
  assert.deepEqual(f.app.violations, []);
});

test("a saved Explore report is republished with the App identity by a process that mints its own token", async (t) => {
  const f = await appExplore(
    t,
    undefined,
    fakeExploreGh("owner/project", "not-the-writer", { failPosts: 1 }),
  );
  assert.equal(await main([...f.args, ...f.appArgs], f.dependencies), 1);
  const failed = await f.saved();
  assert.equal(failed.publication.status, "failed");
  assert.equal(
    await main([...publishArgs(f, failed), ...f.appArgs], f.dependencies),
    0,
  );
  const republished = await f.saved();
  assert.equal(republished.publication.status, "published");
  assert.deepEqual(republished.writerIdentity, failed.writerIdentity);
  assert.equal(f.app.tokens.length, 2);
  const posts = f.gh.calls.filter((call) => call.args.includes("POST"));
  assert.deepEqual(
    posts.map((call) => call.env?.GH_TOKEN),
    f.app.tokens,
  );
});

test("a report saved under another writer identity is not republished by the App, and the refusal names both", async (t) => {
  const gh = fakeExploreGh("owner/project", "operator", { failPosts: 1 });
  const f = await appExplore(t, undefined, gh);
  const { createExploreGithub: _fixtureAdapter, ...production } =
    f.dependencies;
  const attended = await main(f.args, { ...production, gh: gh.gh });
  assert.equal(attended, 1);
  const saved = await f.saved();
  assert.deepEqual(saved.writerIdentity, {
    mode: "gh-fallback",
    login: "operator",
  });
  assert.equal(
    await main([...publishArgs(f, saved), ...f.appArgs], f.dependencies),
    1,
  );
  const refused = await f.saved();
  assert.equal(refused.publication.status, "failed");
  assert.match(
    refused.publication.error,
    /writer identity changed \(saved gh-fallback operator, current github-app factory-fixture\[bot\]\)/u,
  );
  assert.equal(gh.calls.filter((call) => call.args.includes("POST")).length, 1);
});

test("an Explore on a repository without the App installed fails closed before any GitHub call", async (t) => {
  const f = await appExplore(t, { installedOn: ["owner/other"] });
  await assert.rejects(
    main([...f.args, ...f.appArgs], f.dependencies),
    /the App is not installed on owner\/project; no other writer identity is tried/u,
  );
  assert.deepEqual(f.gh.calls, []);
  assert.deepEqual(f.sandbox, []);
});

const linkedBody =
  "See https://github.com/owner/project/issues/10 and https://github.com/owner/project/issues/11";

for (const status of [403, 404, 410])
  test(`an unattended Explore whose first linked reference read gets HTTP ${status} publishes, lists it inaccessible and still reads the second`, async (t) => {
    const gh = fakeExploreGh("owner/project", "not-the-writer", {
      body: linkedBody,
      refuse: { "repos/owner/project/issues/10": status },
    });
    const f = await appExplore(t, undefined, gh);
    assert.equal(await main([...f.args, ...f.appArgs], f.dependencies), 0);
    const saved = await f.saved();
    assert.equal(saved.publication.status, "published");
    assert.deepEqual(
      linkedContext(saved.linkedContext).references.map(
        (reference) => reference.status,
      ),
      ["inaccessible", "read"],
    );
    assert.ok(
      gh.calls.some((call) => call.args[1] === "repos/owner/project/issues/11"),
    );
    const posted = gh.calls.find((call) => call.args.includes("POST"))!;
    assert.match(postedBody(posted), /issues\/10: inaccessible/u);
    assert.deepEqual(f.app.violations, []);
  });

for (const status of [401, 500])
  test(`an unattended Explore whose linked reference read gets HTTP ${status} stops with nothing published`, async (t) => {
    const gh = fakeExploreGh("owner/project", "not-the-writer", {
      body: linkedBody,
      refuse: { "repos/owner/project/issues/10": status },
    });
    const f = await appExplore(t, undefined, gh);
    // The session retries the 500; its pauses are skipped.
    const dependencies = { ...f.dependencies, wait: async () => {} };
    assert.notEqual(await main([...f.args, ...f.appArgs], dependencies), 0);
    assert.ok(!gh.calls.some((call) => call.args.includes("POST")));
    assert.ok(
      !gh.calls.some(
        (call) => call.args[1] === "repos/owner/project/issues/11",
      ),
    );
    assert.notEqual((await f.saved()).publication?.status, "published");
  });
