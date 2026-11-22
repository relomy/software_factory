// An explicitly associated PR review reports issue activity for its separately supplied source issue; a PR number or
// report destination alone never becomes the association. Injected writers and phase runner over temporary Git
// repositories, with HOME pointed at the fixture so the canonical directory is the fixture's.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { fakeTracker } from "./activity-fixtures.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function commitFile(repository, name, contents, message) {
  await writeFile(join(repository, name), contents);
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

async function withReview(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-act-review-"))
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    const repository = join(root, "repo");
    const remote = join(root, "github.com", "o", "r.git");
    await mkdir(join(root, "github.com", "o"), { recursive: true });
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "init", "-q", "-b", "main", repository);
    git(repository, "config", "user.email", "factory@example.invalid");
    git(repository, "config", "user.name", "Factory Test");
    git(repository, "remote", "add", "origin", remote);
    await commitFile(
      repository,
      ".factory.json",
      JSON.stringify({ checks: ["base"] }),
      "base"
    );
    git(repository, "push", "-q", "origin", "main");
    git(repository, "checkout", "-q", "-b", "factory/original");
    const prHead = await commitFile(repository, "pr.txt", "pr", "pr head");
    git(repository, "push", "-q", "origin", "factory/original");
    git(repository, "checkout", "-q", "main");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    const taskPath = join(root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "review-7",
        title: "Review",
        request: "r",
        input: {},
      })
    );
    const tracker = fakeTracker();
    const pullRequest = {
      number: 7,
      url: "https://example.invalid/pull/7",
      draft: true,
      state: "open",
      branch: "factory/original",
      head: prHead,
      baseBranch: "main",
      crossRepository: false,
      body: "Human authored PR description with Closes #999\n",
    };
    const writeTracker = {
      ...tracker,
      getPullRequest: async () => pullRequest,
    };
    const created = [];
    const deps = {
      createWriters: async () => ({
        identity: { mode: "gh-fallback", login: "operator" },
        tracker: writeTracker,
        publication: { git: {}, tracker: writeTracker },
        discussionReader: async () => [],
        report: { local: true },
      }),
      createActivityTracker: async (request) => {
        created.push(request);
        return { tracker, identity: { mode: "gh-fallback", login: "op" } };
      },
      createPhaseRunner: () => ({
        async run(phase) {
          if (phase === "checks")
            return { result: "failed", findings: ["red"] };
          throw new Error(`unexpected phase ${phase}`);
        },
      }),
    };
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await body({
      tracker,
      created,
      deps,
      canonical,
      args: (...extra) => [
        "run",
        "--task",
        taskPath,
        "--review-pr",
        "7",
        "--repo",
        repository,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        codexHome,
        ...extra,
      ],
    });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

async function runCli(args, deps) {
  const lines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await main(args, deps);
  } catch (caught) {
    lines.thrown = caught;
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

const savedReview = async (canonical) =>
  JSON.parse(await readFile(join(canonical, "review-7.json"), "utf8"));

test("a PR review with an explicit --source-issue reports activity for that issue, not for the pull request", () =>
  withReview(async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args("--source-issue", "o/r#12"), deps);
    assert.equal(out.thrown, undefined);
    assert.notEqual(out.code, 0, "the review ends checks-failed");
    const saved = await savedReview(canonical);
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 12 });
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(saved.activity.sync.status, "confirmed");
    assert.deepEqual(created, []);
    assert.deepEqual(
      [...new Set(tracker.calls.map((call) => call.issue))],
      [12]
    );
    assert.deepEqual(tracker.labels, ["bug"]);
  }));

test("a PR review without a source issue runs with a visible skip: the PR number is never an association", () =>
  withReview(async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args(), deps);
    assert.equal(out.thrown, undefined);
    assert.match(out.err.join("\n"), /skipped \(missing-association/);
    const saved = await savedReview(canonical);
    assert.equal(saved.sourceAssociation, undefined);
    assert.equal(saved.activity.skipReason, "missing-association");
    assert.deepEqual(created, []);
    assert.deepEqual(tracker.calls, []);
  }));
