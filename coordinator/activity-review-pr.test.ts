// An explicitly associated PR review reports issue activity for its separately supplied source issue; a PR number or
// report destination alone never becomes the association. Injected writers and phase runner over temporary Git
// repositories, with HOME pointed at the fixture so the canonical directory is the fixture's.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./cli.ts";
import { isRecord, readJson } from "../scripts/test-support/json-reader.ts";
import { fakeTracker } from "./activity-fixtures.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

async function commitFile(
  repository: string,
  name: string,
  contents: string,
  message: string,
) {
  await writeFile(join(repository, name), contents);
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

type Deps = NonNullable<Parameters<typeof main>[1]>;

interface ReviewFixture {
  root: string;
  tracker: ReturnType<typeof fakeTracker>;
  created: unknown[];
  locked: number[];
  pullRequest: { author: { login: string; association: string } } & Record<
    string,
    unknown
  >;
  deps: Deps;
  canonical: string;
  args: (...extra: string[]) => string[];
}

async function withReview(body: (fixture: ReviewFixture) => Promise<void>) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-act-review-")),
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    const repository = join(root, "repo");
    const remote = join(root, "github.com", "o", "r.git");
    await mkdir(join(root, "github.com", "o"), { recursive: true });
    createScratchRepo(remote, { bare: true });
    createScratchRepo(repository);
    git(repository, "remote", "add", "origin", remote);
    await commitFile(
      repository,
      ".factory.json",
      JSON.stringify({ checks: ["base"] }),
      "base",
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
      }),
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
      author: { login: "operator", association: "OWNER" },
      body: "Human authored PR description with Closes #999\n",
    };
    const locked: number[] = [];
    const writeTracker = {
      ...tracker,
      getPullRequest: async () => pullRequest,
      lockConversation: async ({
        number,
      }: {
        number: number;
      }): Promise<"locked"> => {
        locked.push(number);
        return "locked";
      },
    };
    const created: unknown[] = [];
    const deps: Deps = {
      createWriters: async () => ({
        identity: { mode: "gh-fallback", login: "operator" },
        tracker: writeTracker,
        publication: { git: {}, tracker: writeTracker },
        discussionReader: async () => [],
        report: { local: true },
      }),
      createActivityTracker: async (request: unknown) => {
        created.push(request);
        return { tracker, identity: { mode: "gh-fallback", login: "op" } };
      },
      createPhaseRunner: async () => ({
        async run(phase: string) {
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
      "coordinator",
    );
    await body({
      root,
      tracker,
      created,
      locked,
      pullRequest,
      deps,
      canonical,
      args: (...extra: string[]) => [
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

interface CliLines {
  out: string[];
  err: string[];
  code?: number;
  thrown?: unknown;
}

async function runCli(args: string[], deps: Deps) {
  const lines: CliLines = { out: [], err: [] };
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

const savedReview = async (
  canonical: string,
): Promise<Record<string, unknown>> => {
  const saved = readJson(
    await readFile(join(canonical, "review-7.json"), "utf8"),
  );
  assert.ok(isRecord(saved));
  return saved;
};

test("a PR review with an explicit --source-issue labels the pull request and keeps the issue as its association", () =>
  withReview(async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args("--source-issue", "o/r#12"), deps);
    assert.equal(out.thrown, undefined);
    assert.notEqual(out.code, 0, "the review ends checks-failed");
    const saved = await savedReview(canonical);
    assert.ok(isRecord(saved.activity));
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 12 });
    assert.equal(saved.activity.policy, "enabled");
    assert.ok(isRecord(saved.activity.sync));
    assert.equal(saved.activity.sync.status, "confirmed");
    assert.deepEqual(created, []);
    assert.deepEqual(saved.activityTarget, {
      repo: "o/r",
      number: 7,
      kind: "pull-request",
    });
    assert.deepEqual(
      [...new Set(tracker.calls.map((call) => call.issue))],
      [7],
    );
    // The review ended checks-failed, which leaves the owner a pull request to look at.
    assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
  }));

test("a PR review without a source issue labels the pull request: it is not skipped", () =>
  withReview(async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args(), deps);
    assert.equal(out.thrown, undefined);
    assert.doesNotMatch(out.err.join("\n"), /missing-association/);
    const saved = await savedReview(canonical);
    assert.ok(isRecord(saved.activity));
    assert.equal(saved.sourceAssociation, undefined);
    assert.equal(saved.activity.policy, "enabled");
    assert.deepEqual(saved.activityTarget, {
      repo: "o/r",
      number: 7,
      kind: "pull-request",
    });
    assert.deepEqual(created, []);
    assert.deepEqual(
      [...new Set(tracker.calls.map((call) => call.issue))],
      [7],
    );
    const [line] = out.out;
    assert.ok(line !== undefined);
    const summary = readJson(line);
    assert.ok(isRecord(summary));
    assert.ok(isRecord(summary.activity));
    assert.deepEqual(summary.activity.target, {
      repo: "o/r",
      number: 7,
      kind: "pull-request",
    });
  }));

test("a PR review of a hand-opened pull request is refused at admission by an unresolved canonical record and saves nothing", () =>
  withReview(async ({ tracker, deps, canonical, args }) => {
    await mkdir(canonical, { recursive: true });
    await writeFile(
      join(canonical, "older.json"),
      JSON.stringify({
        taskId: "older",
        status: "running",
        history: [],
        events: [],
      }),
    );
    const out = await runCli(args(), deps);
    assert.match(String(out.thrown), /unresolved running execution/);
    assert.deepEqual(tracker.calls, []);
    await assert.rejects(readFile(join(canonical, "review-7.json"), "utf8"));
  }));

test("the CLI entry point exits 1 when an unresolved canonical record refuses a PR review, and saves nothing", () =>
  withReview(async ({ root, pullRequest, canonical, args }) => {
    await mkdir(canonical, { recursive: true });
    await writeFile(
      join(canonical, "older.json"),
      JSON.stringify({
        taskId: "older",
        status: "running",
        history: [],
        events: [],
      }),
    );
    // The reads a review makes before admission; any other `gh` call, a label write included, fails.
    const view = JSON.stringify({
      number: 7,
      url: pullRequest.url,
      isDraft: true,
      state: "OPEN",
      headRefName: pullRequest.branch,
      headRefOid: pullRequest.head,
      baseRefName: "main",
      isCrossRepository: false,
      title: "Review me",
      body: "Human authored",
    });
    const issue = JSON.stringify({
      locked: true,
      user: { login: "operator" },
      author_association: "OWNER",
    });
    await writeFile(join(root, "view.json"), view);
    await writeFile(join(root, "issue.json"), issue);
    await writeFile(
      join(root, "gh"),
      `#!/bin/sh
case "$*" in
"api user --jq .login") echo operator ;;
"pr view 7 "*) cat "${root}/view.json" ;;
"api repos/o/r/issues/7") cat "${root}/issue.json" ;;
*) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${root}${delimiter}${process.env.PATH}`,
    };
    delete env.FACTORY_WRITER_TOKEN;
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./cli.ts", import.meta.url)),
        ...args("--branch", "factory/review"),
      ],
      { encoding: "utf8", env },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /unresolved running execution/);
    assert.doesNotMatch(result.stderr, /unexpected gh call/);
    await assert.rejects(readFile(join(canonical, "review-7.json"), "utf8"));
  }));

test("an issue run locks its issue's conversation and a PR review locks none, through the same tracker", () =>
  withReview(async ({ root, locked, deps, args }) => {
    await runCli(
      [
        "run",
        "--implement-from-main",
        "--issue",
        "12",
        "--repo",
        join(root, "repo"),
        "--state-dir",
        join(root, "issue-state"),
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        join(root, "codex-home"),
      ],
      {
        ...deps,
        fetchIssue: async () => ({ title: "Issue title", body: "Work" }),
      },
    );
    assert.deepEqual(locked.splice(0), [12]);
    const review = await runCli(args(), deps);
    assert.equal(review.thrown, undefined);
    assert.deepEqual(locked, []);
  }));

test("a PR review of a pull request written by an untrusted author is refused and its conversation is not locked", () =>
  withReview(async ({ locked, pullRequest, deps, args }) => {
    pullRequest.author = { login: "mallory", association: "NONE" };
    const out = await runCli(args(), deps);
    assert.equal(out.code, 4);
    assert.match(out.err.join("\n"), /pull request #7 was written by mallory/);
    assert.deepEqual(locked, []);
  }));
