// Direct issue execution activity through the CLI seam: injected writers, phase runner and issue fetch over real
// temporary Git repositories. Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.mjs";
import { createIssueReporter } from "./report.mjs";
import { fakeTracker, operations } from "./activity-fixtures.mjs";

const LABEL = "agent:in-progress";
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function withFixture(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-act-cli-"))
  );
  const home = process.env.HOME;
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    // The canonical directory is derived from the home directory: point it at the fixture.
    process.env.HOME = join(root, "home");
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await body({
      root,
      source,
      codexHome,
      canonical,
      alternate: join(root, "alt"),
    });
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

const issue = async () => ({ title: "Add it", body: "Please", comments: [] });

function phaseRunnerFactory(seen = []) {
  return async (options) => ({
    async run(phase, context) {
      seen.push(phase);
      const repository = context.runRepository.repositoryPath;
      if (phase === "implementation") {
        git(repository, "checkout", "-q", options.branch);
        git(repository, "commit", "-q", "--allow-empty", "-m", "feat: x");
        return {
          result: "implemented",
          head: git(repository, "rev-parse", "HEAD"),
        };
      }
      if (phase === "checks") return { result: "passed" };
      return { result: "approved", reviewedHead: context.currentHead };
    },
  });
}

async function runCli(args, deps) {
  const lines = { out: [], err: [] };
  const { log, error } = console;
  console.log = (...parts) => lines.out.push(parts.join(" "));
  console.error = (...parts) => lines.err.push(parts.join(" "));
  try {
    lines.code = await main(args, deps);
  } finally {
    console.log = log;
    console.error = error;
  }
  return lines;
}

const sandcastle = (fixture) => [
  "--runner",
  "sandcastle",
  "--model",
  "m",
  "--codex-home",
  fixture.codexHome,
];

test("a direct issue run in the canonical directory reports activity, saved association first, even when the reporter targets another issue", () =>
  withFixture(async (fixture) => {
    const seen = {};
    const tracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation !== "add" && operation !== "remove") return;
        const saved = JSON.parse(
          await readFile(
            join(fixture.canonical, "github-o-r-issue-7.json"),
            "utf8"
          )
        );
        seen[operation] = [saved.status, saved.sourceAssociation];
      },
    });
    const comments = [];
    const reporter = createIssueReporter({
      allowGhFallback: true,
      client: {
        listComments: async () => [],
        createComment: async (target, body) => {
          comments.push([target, body]);
          return { id: 1 };
        },
      },
    });
    const out = await runCli(
      ["run", "--issue", "7", "--repo", fixture.source, ...sandcastle(fixture)],
      {
        fetchIssue: issue,
        createPhaseRunner: phaseRunnerFactory(),
        createWriters: async () => ({
          identity: { mode: "gh-fallback", login: "operator" },
          tracker,
          report: { repo: "o/elsewhere", issue: 99, reporter },
          discussionReader: async () => [],
        }),
      }
    );
    assert.equal(out.code, 0);
    assert.deepEqual(seen.add, ["running", { repo: "o/r", issue: 7 }]);
    assert.equal(seen.remove[0], "human-review");
    assert.deepEqual(tracker.labels, ["bug"]);
    // The report went to its own destination; the association stayed the source issue.
    assert.equal(comments[0][0], 99);
    const summary = JSON.parse(out.out[0]);
    assert.equal(summary.activity.policy, "enabled");
    assert.equal(summary.activity.sync.status, "confirmed");
    assert.deepEqual(summary.writerIdentity, {
      mode: "gh-fallback",
      login: "operator",
    });
  }));

test("--no-writers skips labels visibly with no writers or credential lookup, and still saves the association", () =>
  withFixture(async (fixture) => {
    const out = await runCli(
      [
        "run",
        "--issue",
        "7",
        "--no-writers",
        "--repo",
        fixture.source,
        ...sandcastle(fixture),
      ],
      {
        fetchIssue: issue,
        createPhaseRunner: phaseRunnerFactory(),
        createWriters: async () => {
          throw new Error("no credential lookup");
        },
      }
    );
    assert.equal(out.code, 0);
    assert.match(out.err.join("\n"), /skipped \(no-writers/);
    const saved = JSON.parse(
      await readFile(
        join(fixture.canonical, "github-o-r-issue-7-dry.json"),
        "utf8"
      )
    );
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
    assert.equal(saved.activity.skipReason, "no-writers");
    assert.equal(JSON.parse(out.out[0]).activity.skipReason, "no-writers");
    assert.equal(saved.report.status, "not-published");
  }));

test("an alternate state directory keeps execution and publication with a printed and saved skip", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const published = [];
    const out = await runCli(
      [
        "run",
        "--issue",
        "7",
        "--repo",
        fixture.source,
        "--state-dir",
        fixture.alternate,
        ...sandcastle(fixture),
      ],
      {
        fetchIssue: issue,
        createPhaseRunner: phaseRunnerFactory(),
        createWriters: async () => ({
          identity: { mode: "explicit-credential", login: "bot" },
          tracker,
          report: {
            repo: "o/r",
            issue: 7,
            reporter: {
              publish: async (request) => {
                published.push(request.issue);
                return { status: "published", commentId: 1 };
              },
            },
          },
          discussionReader: async () => [],
        }),
      }
    );
    assert.equal(out.code, 0);
    assert.deepEqual(tracker.calls, []);
    assert.deepEqual(published, [7]);
    assert.match(out.err.join("\n"), /skipped \(alternate-state-directory/);
    const saved = JSON.parse(
      await readFile(join(fixture.alternate, "github-o-r-issue-7.json"), "utf8")
    );
    assert.equal(saved.activity.skipReason, "alternate-state-directory");
    // The absent canonical directory was not created for the skip.
    await assert.rejects(readFile(join(fixture.canonical, "x")), {
      code: "ENOENT",
    });
  }));

test("an unassociated task file run continues normally with a visible skip and no inferred association", () =>
  withFixture(async (fixture) => {
    const taskPath = join(fixture.root, "task.json");
    await writeFile(
      taskPath,
      JSON.stringify({
        id: "github-o-r-issue-7-lookalike",
        title: "Fixes #7 in o/r",
        request: "Implements o/r#7",
        input: {},
      })
    );
    const tracker = fakeTracker();
    const out = await runCli(
      [
        "run",
        "--task",
        taskPath,
        "--implement-from-main",
        "--no-writers",
        "--repo",
        fixture.source,
        "--state-dir",
        fixture.alternate,
        ...sandcastle(fixture),
      ],
      {
        createPhaseRunner: phaseRunnerFactory(),
        createWriters: async () => ({ tracker }),
      }
    );
    assert.equal(out.code, 0);
    assert.deepEqual(tracker.calls, []);
    const saved = JSON.parse(
      await readFile(
        join(fixture.alternate, "github-o-r-issue-7-lookalike.json"),
        "utf8"
      )
    );
    assert.equal(saved.sourceAssociation, undefined);
    assert.equal(saved.activity.skipReason, "missing-association");
  }));

test("the fixture runner skips labels visibly without using the tracker", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const out = await runCli(
      ["run", "--issue", "7", "--repo", fixture.source],
      {
        fetchIssue: issue,
        createWriters: async () => ({
          identity: { mode: "gh-fallback", login: null },
          tracker,
          report: { local: true },
          discussionReader: async () => [],
        }),
      }
    );
    assert.notEqual(out.code, undefined);
    assert.deepEqual(tracker.calls, []);
    const saved = JSON.parse(
      await readFile(join(fixture.canonical, "github-o-r-issue-7.json"), "utf8")
    );
    assert.equal(saved.activity.skipReason, "fixture");
    assert.equal(operations(tracker).length, 0);
    assert.equal(LABEL, "agent:in-progress");
  }));

test("a direct run on a pull request number is refused before any state, writer or runner exists", () =>
  withFixture(async (fixture) => {
    await assert.rejects(
      runCli(
        [
          "run",
          "--issue",
          "9",
          "--repo",
          fixture.source,
          ...sandcastle(fixture),
        ],
        {
          fetchIssue: async () => ({
            title: "A pull request",
            body: "Not an issue",
            comments: [],
            url: "https://github.com/o/r/pull/9",
          }),
          createPhaseRunner: () => {
            throw new Error("no phase runner");
          },
          createWriters: async () => {
            throw new Error("no writers");
          },
        }
      ),
      /#9 is a pull request, not an issue/
    );
    await assert.rejects(readdir(fixture.canonical), { code: "ENOENT" });
  }));

test("a duplicate issue run refused for an existing record prints no ended-run summary, no runId, and leaves the record untouched", () =>
  withFixture(async (fixture) => {
    const args = [
      "run",
      "--issue",
      "7",
      "--no-writers",
      "--repo",
      fixture.source,
      ...sandcastle(fixture),
    ];
    const deps = {
      fetchIssue: issue,
      createPhaseRunner: phaseRunnerFactory(),
    };
    const first = await runCli(args, deps);
    assert.equal(first.code, 0);
    assert.equal(JSON.parse(first.out[0]).status, "human-review");
    const recordPath = join(fixture.canonical, "github-o-r-issue-7-dry.json");
    const before = await readFile(recordPath);

    const seen = [];
    const lines = { out: [], err: [] };
    const { log, error } = console;
    console.log = (...parts) => lines.out.push(parts.join(" "));
    console.error = (...parts) => lines.err.push(parts.join(" "));
    try {
      lines.code = await main(args, {
        ...deps,
        createPhaseRunner: phaseRunnerFactory(seen),
      });
    } catch (thrown) {
      lines.thrown = thrown;
    } finally {
      console.log = log;
      console.error = error;
    }
    // The refusal is an explained error (exit 1 in the CLI entry point), never the earlier execution's outcome.
    assert.match(lines.thrown?.message ?? "", /already has a state record/u);
    assert.deepEqual(lines.out, []);
    assert.doesNotMatch(lines.out.join("\n"), /runId/u);
    assert.deepEqual(seen, []);
    assert.deepEqual(await readFile(recordPath), before);
  }));
