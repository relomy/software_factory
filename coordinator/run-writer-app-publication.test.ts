// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./cli.ts";
import { testWithSeatbelt } from "./test-capabilities.ts";
import type { MainDependencies } from "./cli-dependencies.ts";
import {
  prTextFields,
  reviewPrTextFields,
} from "./pull-request-text-fixtures.ts";
import { appFixture } from "./writer-session-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const origin = "https://github.com/example/fixture.git";
const pullUrl = "https://github.com/example/fixture/pull/7";

async function publication(
  t: TestContext,
  {
    command = "run",
    expiry,
  }: {
    command?: "run" | "review";
    expiry?: "push" | "ls-remote" | "fetch";
  } = {},
) {
  const f = await appFixture(t, {
    installedOn: ["example/fixture"],
    ...(expiry ? { expiresAt: new Date(Date.now() - 1000).toISOString() } : {}),
  });
  await writeFile(
    join(f.repo, ".factory.json"),
    JSON.stringify({ checks: ["true"] }),
  );
  git(f.repo, "add", ".factory.json");
  git(f.repo, "commit", "-qm", "checks");
  const marker = join(f.root, "transport");
  const remoteRef = join(f.root, "remote-ref");
  const title = "feat(fixture): add a file";
  // A commit in the source checkout, or in the run's independent repository when the phase was given one.
  async function edit(
    contents = "feature\n",
    runRepository?: { repositoryPath: string; taskRef: string },
  ) {
    const repository = runRepository?.repositoryPath ?? f.repo;
    await writeFile(join(repository, "feature.txt"), contents);
    git(repository, "add", "feature.txt");
    git(repository, "commit", "-qm", title);
    const committed = git(repository, "rev-parse", "HEAD");
    if (runRepository)
      git(repository, "update-ref", runRepository.taskRef, committed);
    return committed;
  }
  let head = git(f.repo, "rev-parse", "HEAD");
  if (command === "review") {
    git(f.repo, "checkout", "-qb", "feature");
    head = await edit();
    await writeFile(remoteRef, head);
  }
  // Intercept only transport to the canonical origin and use a local ref record for the remote's responses.
  // The marker records which operation ran and whether it used the session's env header, without any credential.
  await writeFile(
    join(f.root, "git"),
    `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const args = process.argv.slice(2);
// The run repository fetches the starting commit from the local source checkout; that is not transport to origin.
if (['push', 'ls-remote'].includes(args[0]) || (args[0] === 'fetch' && args.includes('origin'))) {
  if (!args.includes(args[0] === 'fetch' ? 'origin' : ${JSON.stringify(origin)})) process.exit(40);
  const headerHash = createHash('sha256').update(process.env.GIT_CONFIG_VALUE_2 ?? '').digest('hex');
  appendFileSync(${JSON.stringify(marker)}, JSON.stringify([args[0], headerHash === process.env.FACTORY_TEST_HEADER_HASH]) + '\\n');
  if (args[0] === ${JSON.stringify(expiry ?? "")}) {
    console.error("error: unable to read askpass response from '/usr/bin/false'");
    console.error("fatal: could not read Username for 'https://github.com': terminal prompts disabled");
    process.exit(128);
  }
  if (args[0] !== 'fetch') {
    if (args[0] === 'push') writeFileSync(${JSON.stringify(remoteRef)}, args.at(-1).split(':')[0]);
    else if (existsSync(${JSON.stringify(remoteRef)})) console.log(readFileSync(${JSON.stringify(remoteRef)}, 'utf8') + '\\t' + args.at(-1));
    process.exit(0);
  }
  args[args.indexOf('origin')] = '.';
}
const result = spawnSync('/usr/bin/git', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    { mode: 0o700 },
  );
  const calls: string[] = [];
  const output: unknown[] = [];
  t.mock.method(console, "log", (line: unknown) => output.push(line));
  t.mock.method(console, "error", (line: unknown) => output.push(line));
  const previousPath = process.env.PATH;
  process.env.PATH = `${f.root}${delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    delete process.env.FACTORY_TEST_HEADER_HASH;
  });

  const gh: NonNullable<MainDependencies["gh"]> = async (argv, options) => {
    const token = options?.env?.GH_TOKEN;
    assert.ok(token && f.app.tokens.includes(token));
    const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    process.env.FACTORY_TEST_HEADER_HASH = createHash("sha256")
      .update(header)
      .digest("hex");
    calls.push(argv.join(" "));
    if (argv.length === 2 && argv[1] === "repos/example/fixture/issues/1")
      return JSON.stringify({
        title,
        body: "Work",
        html_url: "https://github.com/example/fixture/issues/1",
        user: { login: "operator" },
        author_association: "OWNER",
      });
    if (argv[0] === "pr") {
      if (argv[1] === "list") return "[]";
      if (argv[1] === "create") return pullUrl;
      if (argv[1] === "ready") return "";
      if (argv[1] === "view")
        return JSON.stringify({
          number: 7,
          url: pullUrl,
          isDraft: true,
          state: "OPEN",
          headRefName: "feature",
          headRefOid: head,
          baseRefName: "main",
          isCrossRepository: false,
          title,
          body: "Review this.",
        });
    }
    if (argv.includes("POST")) return JSON.stringify({ id: 11 });
    if (argv.includes("PUT")) return "";
    if (argv.includes("--slurp")) return "[[]]";
    if (/^repos\/example\/fixture\/issues\/\d+$/u.test(argv[1] ?? ""))
      return JSON.stringify({
        title,
        body: "Work",
        comments: 0,
        user: { login: "operator" },
        author_association: "OWNER",
      });
    assert.fail("Unexpected GitHub command");
  };
  const request =
    command === "run"
      ? f.request(command)
      : f
          .request(command)
          .flatMap((arg) =>
            arg === "--issue" ? ["--pr"] : arg === "1" ? ["7"] : [arg],
          );
  // The sandcastle runner gives the run an independent repository, so publication validates and pushes from it.
  const args = [
    ...request,
    ...["--runner", "sandcastle", "--model", "m"],
    ...["--codex-home", join(f.root, "codex")],
  ];
  const code = await main(args, {
    gh,
    fetch: f.app.fetch,
    createPhaseRunner: async () => ({
      async run(
        phase: string,
        context: { runRepository: { repositoryPath: string; taskRef: string } },
      ) {
        if (phase === "implementation") {
          head = await edit("feature\n", context.runRepository);
          return {
            result: "implemented",
            head,
            ...prTextFields,
            prTitle: title,
          };
        }
        if (phase === "checks") return { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: head,
          ...(command === "review"
            ? {
                head: await edit("reviewed feature\n", context.runRepository),
                ...reviewPrTextFields,
              }
            : {}),
        };
      },
    }),
  }).catch((error: unknown) => {
    output.push(error instanceof Error ? error.message : String(error));
    return 1;
  });
  const stateFile = (
    await readdir(f.state).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })
  ).find((file) => file.endsWith(".json"));
  const saved = stateFile
    ? await readFile(join(f.state, stateFile), "utf8")
    : "";
  const operations = await readFile(marker, "utf8");
  assert.doesNotMatch(operations, /false/u);
  const visible = JSON.stringify([saved, output, calls, operations]);
  for (const secret of [
    ...f.app.tokens,
    ...f.app.jwts,
    f.app.keyPem,
    f.keyFile,
  ])
    assert.ok(
      !visible.includes(JSON.stringify(secret).slice(1, -1)),
      "writer credential data stays on the host",
    );
  return { code, calls, saved, output, operations };
}

testWithSeatbelt(
  "unattended implementation publishes its draft, review comment and ready transition as the App",
  async (t) => {
    const { code, calls, operations, output } = await publication(t);
    assert.equal(code, 0, `${String(output.at(-1))}\n${calls.join("\n")}`);
    assert.match(operations, /\["push",true\]/u);
    assert.ok(
      calls.some(
        (call) => call.startsWith("pr create") && call.includes("--draft"),
      ),
    );
    assert.ok(calls.some((call) => call.startsWith("pr ready 7 ")));
    assert.ok(
      calls.some((call) =>
        call.startsWith(
          "api --method POST repos/example/fixture/issues/7/comments",
        ),
      ),
    );
    assert.ok(
      calls.some((call) =>
        call.startsWith(
          "api --method POST repos/example/fixture/issues/1/comments",
        ),
      ),
    );
  },
);

for (const operation of ["push", "ls-remote"] as const)
  testWithSeatbelt(
    `an expired App token on git ${operation} stops implementation with a safe report`,
    async (t) => {
      const { code, calls, saved, output, operations } = await publication(t, {
        expiry: operation,
      });
      assert.equal(code, 1);
      assert.match(operations, new RegExp(operation, "u"));
      assert.match(saved, /installation token expired/u);
      assert.match(JSON.stringify(output), /installation token expired/u);
      assert.ok(!calls.some((call) => call.startsWith("pr create")));
    },
  );

testWithSeatbelt(
  "unattended Review pushes a fix and posts a review as the App",
  async (t) => {
    const { code, calls, saved, output, operations } = await publication(t, {
      command: "review",
    });
    assert.equal(code, 0, `${String(output.at(-1))}\n${calls.join("\n")}`);
    assert.match(saved, /"mode": "github-app"/u);
    assert.match(operations, /\["push",true\]/u);
    assert.ok(
      calls.some((call) =>
        call.startsWith(
          "api --method POST repos/example/fixture/issues/7/comments",
        ),
      ),
    );
    assert.ok(!calls.some((call) => /^pr (edit|ready)/u.test(call)));
  },
);

test("an expired App token while fetching the Review comparison stops before starting", async (t) => {
  const { code, output, saved, calls } = await publication(t, {
    command: "review",
    expiry: "fetch",
  });
  assert.equal(code, 1);
  assert.match(output.join("\n"), /installation token expired/u);
  assert.equal(saved, "");
  assert.deepEqual(
    calls.map((call) => call.split(" ").slice(0, 2).join(" ")),
    [
      // The pull request and its author; a Review does not lock the pull request.
      "pr view",
      "api repos/example/fixture/issues/7",
    ],
  );
});
