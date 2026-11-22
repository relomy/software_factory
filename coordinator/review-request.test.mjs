// `review --pr`: a thin request for the existing PR review path. Identity comes only from the saved run record and
// its saved publication facts, never from pull request text. Fixture tests at the CLI entry with injected writers and
// phase runner over temporary Git repositories; HOME points at the fixture so the canonical directory is the fixture's.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { createImplementationWriters } from "./gh.mjs";
import { runMarker } from "./publication.mjs";
import { fakeTracker } from "./activity-fixtures.mjs";

// withReviewRequest points HOME at its fixture while a test runs; the real home is read once, at import.
const operatorHome = homedir();

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const SAVED_ID = "impl-1";
const PR_URL = "https://github.com/o/r/pull/7";

async function commitFile(repository, name, contents, message) {
  await writeFile(join(repository, name), contents);
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", message);
  return git(repository, "rev-parse", "HEAD");
}

// Every file under a directory with its content digest (empty directories included), keyed by relative path.
async function snapshot(directory, prefix = "") {
  const entries = {};
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name);
    const key = `${prefix}${name}`;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    if ((await stat(path)).isDirectory()) {
      entries[`${key}/`] = "dir";
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      Object.assign(entries, await snapshot(path, `${key}/`));
    } else
      entries[key] = createHash("sha256")
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        .update(await readFile(path))
        .digest("hex");
  }
  return entries;
}

const savedRecord = (head, overrides = {}) => ({
  taskId: SAVED_ID,
  status: "human-review",
  sourceAssociation: { repo: "o/r", issue: 12 },
  publication: {
    branch: `factory/${SAVED_ID}`,
    commit: head,
    startingCommit: head,
    pullRequest: { number: 7, url: PR_URL, draft: true },
  },
  ...overrides,
});

// `record: null` saves nothing; `record(head)` builds the saved implementation record; `pr` overrides the pull request.
async function withReviewRequest(
  { record = savedRecord, pr = {}, extraRecords = {} } = {},
  body
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-review-request-"))
  );
  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    const repository = join(root, "repo");
    // The origin path ends in github.com/o/r.git so the checkout's repository resolves to o/r while staying local.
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
    git(repository, "checkout", "-q", "-b", `factory/${SAVED_ID}`);
    const prHead = await commitFile(repository, "pr.txt", "pr", "pr head");
    git(repository, "push", "-q", "origin", `factory/${SAVED_ID}`);
    git(repository, "checkout", "-q", "main");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });

    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });
    if (record)
      await writeFile(
        join(canonical, `${SAVED_ID}.json`),
        JSON.stringify(record(prHead))
      );
    for (const [name, contents] of Object.entries(extraRecords))
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await writeFile(join(canonical, name), JSON.stringify(contents));
    // Retained work and a report of the saved run: a review request must leave both untouched.
    await mkdir(join(canonical, "runtime", SAVED_ID), { recursive: true });
    await writeFile(join(canonical, "runtime", SAVED_ID, "kept.txt"), "kept");
    await writeFile(join(canonical, `${SAVED_ID}.report.md`), "saved report");

    const tracker = fakeTracker();
    const pullRequest = {
      number: 7,
      url: PR_URL,
      draft: true,
      state: "open",
      branch: `factory/${SAVED_ID}`,
      head: prHead,
      baseBranch: "main",
      crossRepository: false,
      body: `Summary\n\n${runMarker(SAVED_ID)}\nCloses #999\n`,
      ...pr,
    };
    const writeTracker = {
      ...tracker,
      getPullRequest: async () => pullRequest,
    };
    const created = [];
    const phases = [];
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
          phases.push(phase);
          if (phase === "checks")
            return { result: "failed", findings: ["red"] };
          throw new Error(`unexpected phase ${phase}`);
        },
      }),
    };
    await body({
      root,
      repository,
      remote,
      prHead,
      tracker,
      created,
      phases,
      deps,
      canonical,
      args: (...extra) => [
        "review",
        "--pr",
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

const reviewRecords = async (canonical) =>
  (await readdir(canonical)).filter((name) =>
    /^review-7-.+\.json$/u.test(name)
  );

// A refusal names its reason, comes before any lease-protected work, and prints no ended-run summary or run id.
async function assertRefused(fixture, reason, extraArgs = []) {
  const { deps, canonical, created, phases, args } = fixture;
  const before = await snapshot(canonical);
  const out = await runCli(args(...extraArgs), deps);
  assert.equal(out.code, 4);
  assert.match(out.err.join("\n"), reason);
  assert.deepEqual(out.out, [], "no summary or runId is printed");
  assert.doesNotMatch(out.err.join("\n"), /runId|"taskId"/u);
  assert.deepEqual(phases, [], "no phase ran");
  assert.deepEqual(created, [], "no activity tracker was built");
  assert.deepEqual(
    await snapshot(canonical),
    before,
    "no lease, record, diagnostics or runtime was created or changed"
  );
}

const refusals = [
  {
    name: "a valid factory marker alongside a malformed marker",
    options: {
      pr: {
        body: `${runMarker(SAVED_ID)}\n<!-- software-factory-run:broken marker -->`,
      },
    },
    reason: /malformed factory run marker/u,
  },
  {
    name: "a malformed factory marker",
    options: { pr: { body: "<!-- software-factory-run:broken marker -->" } },
    reason: /malformed factory run marker/u,
  },
  {
    name: "a closed pull request",
    options: { pr: { state: "closed" } },
    reason: /Pull request #7 is closed/u,
  },
  {
    name: "a merged pull request",
    options: { pr: { state: "merged" } },
    reason: /Pull request #7 is merged/u,
  },
  {
    name: "a marker that is not a valid task id (no path is built from it)",
    options: { pr: { body: "<!-- software-factory-run:../../etc/x -->\n" } },
    reason: /invalid task id/u,
  },
  {
    name: "two different markers",
    options: {
      pr: {
        body: `${runMarker(SAVED_ID)}\n${runMarker("other-task")}\n`,
      },
    },
    reason: /more than one factory run marker/u,
  },
  {
    name: "a marker with no saved run record",
    options: { record: null },
    reason: /no saved run record for task impl-1/u,
  },
  {
    name: "a record without saved publication",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication;
        return saved;
      },
    },
    reason: /no saved publication\b/u,
  },
  {
    name: "a record without a saved pull request number",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication.pullRequest.number;
        return saved;
      },
    },
    reason: /publication\.pullRequest\.number/u,
  },
  {
    name: "a record without a saved pull request url",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication.pullRequest.url;
        return saved;
      },
    },
    reason: /publication\.pullRequest\.url/u,
  },
  {
    name: "a record without a saved branch",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        delete saved.publication.branch;
        return saved;
      },
    },
    reason: /publication\.branch/u,
  },
  {
    name: "a saved pull request number that differs from the requested one",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.pullRequest.number = 8;
        saved.publication.pullRequest.url = "https://github.com/o/r/pull/8";
        return saved;
      },
    },
    reason: /publication\.pullRequest\.number is 8, not #7/u,
  },
  {
    name: "a saved pull request url whose number differs from the saved number",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.pullRequest.url = "https://github.com/o/r/pull/9";
        return saved;
      },
    },
    reason: /publication\.pullRequest\.url/u,
  },
  {
    name: "a saved pull request in a different repository",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.pullRequest.url = "https://github.com/x/y/pull/7";
        return saved;
      },
    },
    reason: /repository x\/y, not o\/r/u,
  },
  {
    name: "a pull request head in a different repository (a fork)",
    options: { pr: { crossRepository: true } },
    reason: /head is in a different repository/u,
  },
  {
    name: "a saved branch that is not factory/<task id>",
    options: {
      record: (head) => {
        const saved = savedRecord(head);
        saved.publication.branch = "factory/someone-else";
        return saved;
      },
    },
    reason: /publication\.branch factory\/someone-else is not factory\/impl-1/u,
  },
  {
    name: "a pull request head branch that differs from the saved branch",
    options: { pr: { branch: "factory/moved" } },
    reason:
      /head branch factory\/moved is not the saved branch factory\/impl-1/u,
  },
];

for (const { name, options, reason } of refusals)
  test(`review --pr refuses ${name} before any lease-protected work`, () =>
    withReviewRequest(options, (fixture) => assertRefused(fixture, reason)));

test("review --pr refuses a non-numeric pull request before reading anything", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    const out = await runCli(
      ["review", "--pr", "seven", ...args().slice(3)],
      deps
    );
    assert.match(out.thrown?.message ?? "", /--pr requires a pull request/u);
    assert.deepEqual(out.out, []);
  }));

test("review --pr rejects options that would supply identity or change the review path", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    for (const extra of [
      ["--source-issue", "o/r#99"],
      ["--branch", "factory/x"],
      ["--task", "t.json"],
      ["--no-writers"],
      ["--issue", "3"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const out = await runCli(args(...extra), deps);
      assert.match(
        out.thrown?.message ?? "",
        /is not accepted by review/u,
        extra[0]
      );
    }
  }));

test("a review request passes the saved association to the review path, so admission and activity run", () =>
  withReviewRequest({}, async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args(), deps);
    assert.equal(out.thrown, undefined);
    assert.notEqual(out.code, 0, "the review ends checks-failed");
    const [name] = await reviewRecords(canonical);
    const saved = JSON.parse(await readFile(join(canonical, name), "utf8"));
    const id = name.replace(/\.json$/u, "");
    // Never the PR text's `Closes #999`, only the saved association.
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 12 });
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(saved.activity.sync.status, "confirmed");
    // The checkout is o/r, so the writers' own tracker serves the activity label; no second tracker is built.
    assert.deepEqual(created, []);
    const writes = tracker.calls
      .filter((call) => call.operation !== "read")
      .map(({ signal: _signal, ...call }) => call);
    assert.deepEqual(writes, [
      { operation: "add", repo: "o/r", issue: 12, label: "agent:in-progress" },
      {
        operation: "remove",
        repo: "o/r",
        issue: 12,
        label: "agent:in-progress",
      },
    ]);
    assert.deepEqual(
      [...new Set(tracker.calls.map((call) => call.issue))],
      [12]
    );
    assert.equal(saved.publication.pullRequest.number, 7);
    assert.equal(saved.publication.branch, `factory/${SAVED_ID}`);
    assert.match(id, /^review-7-[a-f0-9]{8}$/u);
    assert.match(out.out.join("\n"), new RegExp(`"taskId": "${id}"`, "u"));
  }));

test("a review request is refused by admission while another unresolved record exists", () =>
  withReviewRequest(
    {
      extraRecords: {
        "stuck.json": {
          taskId: "stuck",
          status: "running",
          sourceAssociation: { repo: "o/r", issue: 40 },
        },
      },
    },
    async ({ created, phases, deps, canonical, args }) => {
      const out = await runCli(args(), deps);
      assert.match(
        out.thrown?.message ?? "",
        /stuck\.json.*unresolved running execution/u
      );
      assert.deepEqual(out.out, []);
      assert.deepEqual(phases, []);
      assert.deepEqual(created, []);
      assert.deepEqual(await reviewRecords(canonical), []);
    }
  ));

test("repeated review requests mint new review task ids and modify no existing record, report or retained work", () =>
  withReviewRequest({}, async ({ deps, canonical, args }) => {
    const before = await snapshot(canonical);
    const first = await runCli(args(), deps);
    const second = await runCli(args(), deps);
    assert.equal(first.thrown, undefined);
    assert.equal(second.thrown, undefined);
    const ids = (await reviewRecords(canonical)).map((name) =>
      name.replace(/\.json$/u, "")
    );
    assert.equal(new Set(ids).size, 2, "each request is a new review task");
    const after = await snapshot(canonical);
    // Everything that existed before (saved record, report, retained work) is byte-for-byte unchanged.
    for (const key of Object.keys(before))
      assert.equal(after[key], before[key], `${key} is unchanged`);
  }));

// The fixture's origin is a local bare repository. This `git` stand-in sends the GitHub URL (and a fetch of `origin`)
// there and hands descriptor 3, the hook supervisor's pipe, through to the real git.
const gitStandIn = (remote) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'fetch' && args.includes('origin'))
  args[args.indexOf('origin')] = ${JSON.stringify(remote)};
if (args[0] === 'push')
  args[args.indexOf('https://github.com/o/r.git')] = ${JSON.stringify(remote)};
const result = spawnSync('/usr/bin/git', args, {
  stdio: args[0] === 'push' ? [0, 1, 2, 3] : 'inherit',
});
process.exit(result.status ?? 1);
`;

test("review --pr gives its writers the review task's diagnostics directory, so a hook-rejected push keeps its output tail", () =>
  withReviewRequest(
    {},
    async ({ root, repository, remote, prHead, deps, canonical, args }) => {
      git(
        repository,
        "remote",
        "set-url",
        "origin",
        "https://github.com/o/r.git"
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "git"), gitStandIn(remote), { mode: 0o700 });
      await writeFile(
        join(repository, ".git", "hooks", "pre-push"),
        `#!${process.execPath}\nprocess.stderr.write('hook-tail-marker\\n');\nprocess.exitCode = 1;\n`,
        { mode: 0o700 }
      );
      // writerAccess refuses a token under a temporary directory, so it lives in the operator's real home.
      const tokenDirectory = await mkdtemp(
        join(operatorHome, ".factory-review-token-test-")
      );
      const tokenFile = join(tokenDirectory, "token");
      await writeFile(tokenFile, "synthetic-writer-canary\n", { mode: 0o600 });
      let writers;
      const unattended = {
        ...deps,
        gh: async () => "fixture-writer",
        // Real writers (so the real publisher), reading the pull request through the fixture's tracker.
        createWriters: async (options) => {
          writers = await createImplementationWriters(options);
          return { ...writers, tracker: (await deps.createWriters()).tracker };
        },
      };
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        const out = await runCli(
          args("--unattended", "--writer-token-file", tokenFile),
          unattended
        );
        assert.equal(out.thrown, undefined);
        let tailPath;
        await assert.rejects(
          writers.publication.git.publishBranch({
            branch: "factory/diagnostic",
            commit: prHead,
            startingCommit: git(repository, "rev-parse", "main"),
          }),
          (error) => {
            assert.match(error.message, /hook failure; git push/u);
            tailPath = /hook-output=(\S+)\)/u.exec(error.message)?.[1];
            return true;
          }
        );
        assert.ok(tailPath, "the failure reports hook-output=");
        assert.match(
          tailPath,
          new RegExp(
            `^${join(canonical, "diagnostics", "review-7-").replaceAll(".", "\\.")}[0-9a-f]{8}/push-hook-output-tail\\.log$`,
            "u"
          )
        );
        assert.match(await readFile(tailPath, "utf8"), /hook-tail-marker/u);
      } finally {
        process.env.PATH = previous;
        await rm(tokenDirectory, { recursive: true, force: true });
      }
    }
  ));
