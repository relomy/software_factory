// Which pull requests a PR-head run may review (open, same repository, resolved at their current head), and the CLI's
// refusal of `--review-pr` without a repository and a report target.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createGhTracker } from "./gh.ts";
import { resolveFactoryPullRequest, runMarker } from "./publication.ts";
import { resolveReviewPullRequest } from "./review-admission.ts";
import { ReviewRefusal } from "./review-request.ts";

// `gh pr view` serves the pull request; the REST issue endpoint serves who wrote it, their association and the lock.
function fakeGh(
  pr: unknown,
  author: { login: string; association: string } = {
    login: "operator",
    association: "OWNER",
  },
  locked = false
) {
  return async (args: string[]) => {
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify(pr);
    if (args[0] === "api" && args[1] === "repos/o/r/issues/7")
      return JSON.stringify({
        user: {
          login: author.login,
          type: author.login.endsWith("[bot]") ? "Bot" : "User",
        },
        author_association: author.association,
        locked,
      });
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

const resolve = (
  pr: unknown,
  author?: { login: string; association: string },
  locked?: boolean
) =>
  resolveFactoryPullRequest({
    tracker: createGhTracker({
      secrets: () => [],
      repo: "o/r",
      gh: fakeGh(pr, author, locked),
    }),
    number: 7,
    trust: { appLogin: "relomy-factory[bot]" },
  });

test("only open same-repository pull requests can be reviewed, resolved at their current head", async () => {
  const head = "9".repeat(40);
  const factoryPr = {
    number: 7,
    url: "u",
    isDraft: true,
    state: "OPEN",
    headRefName: "factory/x",
    headRefOid: head,
    baseRefName: "release/1",
    isCrossRepository: false,
    title: "feat: review me",
    body: `${runMarker("x")}\nbody`,
  };
  assert.deepEqual(await resolve(factoryPr), {
    number: 7,
    url: "u",
    draft: true,
    branch: "factory/x",
    head,
    baseBranch: "release/1",
    crossRepository: false,
    title: "feat: review me",
    body: `${runMarker("x")}\nbody`,
  });
  await assert.rejects(
    resolve({ ...factoryPr, isCrossRepository: true }),
    /same-repository/u
  );
  await assert.rejects(resolve({ ...factoryPr, state: "MERGED" }), /merged/i);
  await assert.rejects(resolve({ ...factoryPr, state: "CLOSED" }), /closed/i);
  assert.equal(
    (await resolve({ ...factoryPr, body: "human PR" })).body,
    "human PR"
  );
  assert.equal(
    (
      await resolve({
        ...factoryPr,
        headRefName: "feature/y",
        headRefOid: head,
        headRepository: { nameWithOwner: "o/r" },
        branch: "feature/y",
      })
    ).branch,
    "feature/y"
  );
});

test("a locked pull request is refused as locked before a PR-head run resolves its head, config or model run", async () => {
  const pr = {
    number: 7,
    url: "u",
    isDraft: false,
    state: "OPEN",
    headRefName: "factory/x",
    headRefOid: "9".repeat(40),
    baseRefName: "main",
    isCrossRepository: false,
    title: "feat: review me",
    body: "body",
  };
  await assert.rejects(
    resolve(pr, undefined, true),
    /Pull request #7's conversation is locked/u
  );
  const tracker = createGhTracker({
    secrets: () => [],
    repo: "o/r",
    gh: fakeGh(pr, undefined, true),
  });
  await assert.rejects(
    resolveReviewPullRequest({
      options: {
        reviewPullRequest: 7,
        repositoryPath: "/nonexistent",
      } as never,
      task: { id: "review-7-abcd1234", input: {} },
      commands: {} as never,
      writers: {
        tracker,
        identity: { mode: "github-app", login: "relomy-factory[bot]" },
      } as never,
      stateDirectory: "/nonexistent-state",
    }),
    (error: Error & { code?: string }) => {
      assert.ok(error instanceof ReviewRefusal);
      assert.equal(error.code, "locked");
      assert.match(error.message, /Pull request #7's conversation is locked/u);
      return true;
    }
  );
});

test("a pull request is reviewed only when its author is an owner, a collaborator or the factory's App", async () => {
  const pr = {
    number: 7,
    url: "u",
    isDraft: true,
    state: "OPEN",
    headRefName: "factory/x",
    headRefOid: "9".repeat(40),
    baseRefName: "main",
    isCrossRepository: false,
    title: "feat: review me",
    body: "body",
  };
  for (const author of [
    { login: "alice", association: "OWNER" },
    { login: "bob", association: "COLLABORATOR" },
    { login: "relomy-factory[bot]", association: "NONE" },
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially.
    assert.equal((await resolve(pr, author)).number, 7);
  for (const author of [
    { login: "mallory", association: "NONE" },
    { login: "carol", association: "CONTRIBUTOR" },
    { login: "relomy-factory", association: "NONE" },
  ])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations serially.
    await assert.rejects(
      resolve(pr, author),
      new RegExp(`pull request #7 was written by ${author.login}`, "u")
    );
});

test("--review-pr requires a repo and a report target or --no-writers", () => {
  const cli = new URL("./cli.ts", import.meta.url).pathname;
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [cli, "run", "--task", "/nonexistent.json", ...args],
      { encoding: "utf8" }
    );
  assert.match(run("--review-pr", "7").stderr, /--review-pr requires --repo/);
  assert.match(
    run("--review-pr", "7", "--repo", ".", "--no-writers").stderr,
    /--review-pr cannot be combined with --no-writers/
  );
  assert.match(
    run(
      "--review-pr",
      "7",
      "--repo",
      ".",
      "--implement-from-main",
      "--issue",
      "1"
    ).stderr,
    /cannot be combined/
  );
});
