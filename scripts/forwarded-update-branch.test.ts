// A forwarded `update-branch` request as far as one test can follow it with real code: the receiver's step
// (validation, the real writer session over the fake GitHub App, the label consumed), `coordinatorArgs`, the real
// coordinator `main` (option parsers, writer session, admission, the activity tracker), a clean merge in a scratch
// repository pushed to a local origin, the end, and the admission of a following review.
// Faked: GitHub's HTTP (the App API and the `gh` calls) and the sandbox that runs the target's checks. The join is
// the values the receiver's step wrote (`checkout`) and the environment the workflow gives `coordinator-command.ts`.
// Not covered: the forwarder workflow's `if:` and `factory.yml` in `relomy/factory_ops`, which are not code here.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { assertCanonicalAdmission } from "../coordinator/activity.ts";
import { main } from "../coordinator/cli.ts";
import { defaultStateDirectory } from "../coordinator/engine.ts";
import {
  PR_BRANCH,
  commitFiles,
} from "../coordinator/update-branch-fixture.ts";
import {
  forwardedRequest,
  validFactoryJson,
} from "./forwarded-app-request-fixture.ts";
import { coordinatorArgs } from "./coordinator-command.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

const repository = "relomy/dk_results";

test("a forwarded update-branch request updates the branch, ends the labels, and leaves the factory admitting a review", async (t) => {
  const request = await forwardedRequest(t, {
    operation: "update-branch",
    origin: null,
  });
  const home = request.home;
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = previousHome;
  });

  // GitHub's repository, as a local bare origin whose path ends where the slug reads from: `github.com/<slug>.git`.
  const origin = join(request.home, "github.com", `${repository}.git`);
  mkdirSync(join(request.home, "github.com", "relomy"), { recursive: true });
  createScratchRepo(origin, { bare: true });
  const seed = createScratchRepo(join(request.home, "seed"));
  git(seed, "remote", "add", "origin", origin);
  commitFiles(
    seed,
    { "a.txt": "a\n", ".factory.json": validFactoryJson },
    "seed",
  );
  git(seed, "push", "-q", "origin", "main");
  git(seed, "switch", "-q", "-c", PR_BRANCH);
  const headBefore = commitFiles(seed, { "pr.txt": "pr\n" }, "pull request");
  git(seed, "push", "-q", "origin", PR_BRANCH);
  git(seed, "switch", "-q", "main");
  const baseTip = commitFiles(seed, { "b.txt": "base\n" }, "base moved");
  git(seed, "push", "-q", "origin", "main");

  // The receiver's step: validates, opens the real writer session, consumes the label.
  assert.equal(await request.step(), undefined);
  const outputs = readFileSync(request.outputFile, "utf8");
  assert.match(outputs, /^consumed=true$/mu);
  assert.match(outputs, new RegExp(`^checkout=${request.checkout}$`, "mu"));
  assert.ok(
    request.calls.includes(
      `DELETE ${request.endpoint}/labels/agent:update-branch`,
    ),
  );
  // GitHub is the local origin from here on. Unattended git insists on an https github.com origin and refuses URL
  // rewrites in config, so a `git` ahead of the real one on PATH sends the network calls (`fetch`, `push`) to it.
  const shimDirectory = join(request.home, "shim");
  mkdirSync(shimDirectory);
  const shim = join(shimDirectory, "git");
  writeFileSync(
    shim,
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
let index = 0;
while (index < args.length && args[index].startsWith("-"))
  index += args[index] === "-c" || args[index] === "-C" ? 2 : 1;
const network = ["fetch", "push"].includes(args[index]);
const run = network
  ? [...args.slice(0, index), "-c", "protocol.file.allow=always", ...args.slice(index).map((a) => (a === ${JSON.stringify(`https://github.com/${repository}.git`)} ? ${JSON.stringify(origin)} : a))]
  : args;
const result = spawnSync(${JSON.stringify(realGit)}, run, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${shimDirectory}:${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });

  const tokenFile = join(request.home, "claude-token");
  writeFileSync(tokenFile, "synthetic-token\n", { mode: 0o600 });
  const args = coordinatorArgs({
    OPERATION: "update-branch",
    NUMBER: "5",
    FORWARDED_CHECKOUT: request.checkout,
    HOME: home,
    CLAUDE_TOKEN_FILE: tokenFile,
    APP_KEY_FILE: request.keyFile,
    APP_CLIENT_ID: request.app.clientId,
    APP_SLUG: request.app.slug,
    GITHUB_RUN_ID: "99",
    GITHUB_RUN_ATTEMPT: "1",
  });
  assert.equal(args[0], "coordinator/cli.ts");

  // GitHub's side of the pull request: labels it carries and the comments it receives.
  const labels = new Set(["agent:needs-attention"]);
  const labelLog: string[] = [];
  const comments: string[] = [];
  const github = (argv: string[], settings?: { input?: string }) => {
    const [command, ...rest] = argv;
    const path = rest.find((part) => part.startsWith("repos/")) ?? "";
    const method = rest.includes("POST")
      ? "POST"
      : rest.includes("DELETE")
        ? "DELETE"
        : "GET";
    const issue = `repos/${repository}/issues/5`;
    if (command === "pr" && rest[0] === "view")
      return JSON.stringify({
        number: 5,
        url: `https://github.com/${repository}/pull/5`,
        isDraft: false,
        state: "OPEN",
        headRefName: PR_BRANCH,
        headRefOid: headBefore,
        baseRefName: "main",
        isCrossRepository: false,
        title: "A change",
        body: "Adds a file.",
      });
    if (path === issue && method === "GET")
      return JSON.stringify({
        user: { login: "relomy", type: "User" },
        author_association: "OWNER",
      });
    if (path.startsWith(`${issue}/labels?`))
      return JSON.stringify([[...labels].map((name) => ({ name }))]);
    if (path.startsWith(`repos/${repository}/labels/`) && method === "GET")
      return "{}";
    if (path === `${issue}/labels` && method === "POST") {
      const [added] = (
        JSON.parse(settings?.input ?? "{}") as { labels: string[] }
      ).labels;
      labelLog.push(`add ${added}`);
      labels.add(added!);
      return "[]";
    }
    if (path.startsWith(`${issue}/labels/`) && method === "DELETE") {
      const removed = decodeURIComponent(path.slice(`${issue}/labels/`.length));
      labelLog.push(`remove ${removed}`);
      labels.delete(removed);
      return "[]";
    }
    if (path === `${issue}/comments` && method === "POST") {
      comments.push(
        (JSON.parse(settings?.input ?? "{}") as { body: string }).body,
      );
      return JSON.stringify({ id: 1 });
    }
    assert.fail(`unexpected GitHub call: ${argv.join(" ")}`);
  };

  const exitCode = await main(args.slice(1), {
    gh: async (argv, settings) => github(argv, settings),
    fetch: request.app.fetch,
    // The sandbox: the target's checks pass on the merge commit.
    createPhaseRunner: () =>
      Promise.resolve({
        run: () => Promise.resolve({ result: "passed", findings: [] }),
        close: () => Promise.resolve(),
      }),
    writeRunRecord: () => Promise.resolve(true),
  });
  assert.equal(exitCode, 0);

  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /update-branch/u);
  // No saved record says an earlier update-branch run set the attention label, so it stays.
  assert.deepEqual(labelLog, [
    "add agent:in-progress",
    "remove agent:in-progress",
  ]);
  assert.deepEqual([...labels], ["agent:needs-attention"]);
  const headAfter = git(origin, "rev-parse", `refs/heads/${PR_BRANCH}`);
  assert.notEqual(headAfter, headBefore);
  git(origin, "merge-base", "--is-ancestor", baseTip, headAfter);
  git(origin, "merge-base", "--is-ancestor", headBefore, headAfter);

  // The saved record ended, so the next review (or run, or explore) is admitted in the same state directory.
  const state = defaultStateDirectory();
  const saved = readdirSync(state).filter((name) =>
    name.startsWith("update-branch-5-"),
  );
  assert.equal(saved.length, 1);
  await assertCanonicalAdmission({
    stateDirectory: state,
    selectedTaskId: "review-5",
    repo: "owner/repo",
  });
});
