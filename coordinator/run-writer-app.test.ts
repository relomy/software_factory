// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import { defaultStateDirectory } from "./engine.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import { appFixture } from "./writer-session-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const repository = "example/fixture";
const permissions = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
};

test("unattended implementation mints a scoped App token and reports as the bot", async (t) => {
  const { app, request, state, repo, keyFile, root } = await appFixture(t);
  await writeFile(
    join(repo, ".factory.json"),
    JSON.stringify({ checks: ["true"] })
  );
  git(repo, "add", ".factory.json");
  git(repo, "commit", "-qm", "checks");
  const home = join(root, "activity-home");
  await mkdir(home);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const canonical = defaultStateDirectory();
  const args = request("run").map((arg) => (arg === state ? canonical : arg));
  const outbound: unknown[] = [];
  const labelWrites: string[] = [];
  let active = false;
  const gh: NonNullable<MainDependencies["gh"]> = async (argv, options) => {
    assert.ok(
      app.tokens.includes(options?.env?.GH_TOKEN ?? ""),
      "App token reaches gh through env"
    );
    assert.notEqual(argv[1], "user");
    outbound.push(argv);
    if (argv.length === 2 && argv[1] === "repos/example/fixture/issues/1")
      return JSON.stringify({
        title: "Fixture",
        body: "Work",
        html_url: "https://github.com/example/fixture/issues/1",
        user: { login: "operator" },
        author_association: "OWNER",
      });
    if (argv[1]?.includes("/labels?"))
      return JSON.stringify([active ? [{ name: "agent:in-progress" }] : []]);
    if (argv[1]?.includes("/labels/agent%3A")) return "{}";
    if (argv.includes("POST") && argv.some((arg) => arg.endsWith("/labels"))) {
      assert.equal(options?.input, '{"labels":["agent:in-progress"]}');
      labelWrites.push("add");
      active = true;
      return "{}";
    }
    if (
      argv.includes("DELETE") &&
      argv.some((arg) => arg.endsWith("/labels/agent%3Ain-progress"))
    ) {
      labelWrites.push("remove");
      active = false;
      return "";
    }
    if (argv.includes("POST")) {
      outbound.push(options?.input);
      assert.match(options?.input ?? "", /factory-fixture\[bot\]/u);
      return JSON.stringify({ id: 11 });
    }
    return "[[]]";
  };
  const output: unknown[][] = [];
  t.mock.method(console, "log", (...lines: unknown[]) => output.push(lines));
  assert.equal(
    await main(
      [
        ...args,
        "--runner",
        "sandcastle",
        "--model",
        "fixture",
        "--codex-home",
        join(root, "codex"),
      ],
      {
        gh,
        fetch: app.fetch,
        createPhaseRunner: async (...options) => {
          outbound.push(options);
          return {
            async run() {
              return { result: "question", questions: ["Proceed?"] };
            },
          };
        },
      }
    ),
    3
  );
  assert.deepEqual(labelWrites, ["add", "remove"]);
  assert.deepEqual(app.violations, []);
  assert.deepEqual(
    app.requests
      .filter(({ method }) => method === "POST")
      .map(({ body }) => body),
    [{ repositories: ["fixture"], permissions }]
  );
  const saved = await readFile(
    join(canonical, "github-example-fixture-issue-1.json"),
    "utf8"
  );
  assert.match(saved, /"mode": "github-app"/u);
  assert.match(saved, /factory-fixture\[bot\]/u);
  assert.match(JSON.stringify(output), /factory-fixture\[bot\]/u);
  const visible = JSON.stringify([saved, output, outbound]);
  for (const secret of [...app.tokens, ...app.jwts, app.keyPem, keyFile])
    assert.ok(
      !visible.includes(JSON.stringify(secret).slice(1, -1)),
      "writer credential data stays on the host"
    );
});

test("resuming a task's checks mints a new token for the same repository", async (t) => {
  const { app, request, repo, root } = await appFixture(t);
  await writeFile(
    join(repo, ".factory.json"),
    JSON.stringify({ checks: ["true"] })
  );
  git(repo, "add", ".factory.json");
  git(repo, "commit", "-qm", "checks");
  const head = git(repo, "rev-parse", "HEAD");
  const task = join(root, "task.json");
  await writeFile(
    task,
    JSON.stringify({ id: "resume-app", request: "Work", input: { head } })
  );
  const args = request("run").flatMap((arg) =>
    arg === "--issue" ? ["--task"] : arg === "1" ? [task] : [arg]
  );
  const phases: string[] = [];
  t.mock.method(console, "log", () => {});
  const deps: MainDependencies = {
    fetch: app.fetch,
    gh: async () =>
      assert.fail("no GitHub command expected for the task-file run"),
    createPhaseRunner: async () => ({
      async run(phase) {
        phases.push(phase);
        return phase === "implementation"
          ? {
              result: "implemented",
              head,
              ...prTextFields,
              prTitle: "feat(fixture): update fixture",
            }
          : { result: "failed", findings: ["Still failing"] };
      },
    }),
  };
  assert.equal(await main(args, deps), 2);
  phases.length = 0;
  assert.equal(await main([...args, "--resume-checks"], deps), 2);
  assert.ok(phases.length > 0 && phases.every((phase) => phase === "checks"));
  assert.ok(
    app.tokens[0] !== app.tokens[1],
    "each invocation uses its own minted token"
  );
  assert.deepEqual(
    app.requests
      .filter(({ method }) => method === "POST")
      .map(({ body }) => body),
    [
      { repositories: ["fixture"], permissions },
      { repositories: ["fixture"], permissions },
    ]
  );
});

test("unattended Review reads the PR with a scoped App token and no user lookup", async (t) => {
  const { app, request } = await appFixture(t);
  const args = request("review").map((arg) =>
    arg === "--issue" ? "--pr" : arg
  );
  const calls: string[][] = [];
  t.mock.method(console, "error", () => {});
  assert.equal(
    await main(args, {
      fetch: app.fetch,
      gh: async (argv, options) => {
        calls.push(argv);
        assert.ok(app.tokens.includes(options?.env?.GH_TOKEN ?? ""));
        return JSON.stringify({ state: "CLOSED" });
      },
    }),
    4
  );
  // The request is accepted (its conversation is read and locked), then the pull request and its author are read.
  assert.deepEqual(
    calls.map((argv) => argv.slice(0, 2)),
    [
      ["api", `repos/${repository}/issues/1`],
      ["api", "--method"],
      ["pr", "view"],
      ["api", `repos/${repository}/issues/1`],
    ]
  );
  assert.deepEqual(
    app.requests.at(0)?.path,
    `/repos/${repository}/installation`
  );
  assert.deepEqual(app.requests.find(({ method }) => method === "POST")?.body, {
    repositories: ["fixture"],
    permissions,
  });
  assert.deepEqual(app.violations, []);
});
