// Direct issue execution activity through the CLI seam: injected writers, phase runner and issue fetch over real
// temporary Git repositories. Never a model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createIssueReporter } from "./report.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import { fakeTracker } from "./activity-typed-fixtures.ts";
import { parseRecord, runSummary } from "./activity-record-fixtures.ts";
import { fields } from "./shape-parsers.ts";
// Direct issue execution activity through the CLI seam: the canonical run, --no-writers, an alternate state
// directory and an unassociated task file. Injected writers, phase runner and issue fetch over real temporary Git
// repositories; never a model, GitHub or the real home directory. Shared fixture: `activity-cli-fixture.ts`.
import {
  issue,
  phaseRunnerFactory,
  runCli,
  sandcastle,
  withFixture,
} from "./activity-cli-fixture.ts";

test("a direct issue run in the canonical directory reports activity, saved association first, even when the reporter targets another issue", () =>
  withFixture(async (fixture) => {
    const seen: { add?: unknown[]; remove?: unknown[] } = {};
    const tracker = fakeTracker({
      labels: ["bug"],
      observe: async (operation) => {
        if (operation !== "add" && operation !== "remove") return;
        const saved = parseRecord(
          await readFile(
            join(fixture.canonical, "github-o-r-issue-7.json"),
            "utf8",
          ),
        );
        seen[operation] = [saved.status, saved.sourceAssociation];
      },
    });
    const comments: unknown[][] = [];
    const reporter = createIssueReporter({
      session: fakeWriterSession({ mode: "gh-fallback" }),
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
      },
    );
    assert.equal(out.code, 0);
    assert.deepEqual(seen.add, ["running", { repo: "o/r", issue: 7 }]);
    assert.equal(seen.remove?.[0], "human-review");
    assert.deepEqual(tracker.labels, ["bug"]);
    // The report went to its own destination; the association stayed the source issue.
    assert.equal(comments[0]?.[0], 99);
    const summary = runSummary(out.out[0]);
    assert.equal(summary.activity?.policy, "enabled");
    assert.equal(summary.activity?.sync?.status, "confirmed");
    assert.deepEqual(
      (summary.activity as { target?: unknown } | undefined)?.target,
      { repo: "o/r", number: 7, kind: "issue" },
    );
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
      },
    );
    assert.equal(out.code, 0);
    assert.match(out.err.join("\n"), /skipped \(no-writers/);
    const saved = parseRecord(
      await readFile(
        join(fixture.canonical, "github-o-r-issue-7-dry.json"),
        "utf8",
      ),
    );
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 7 });
    assert.equal(saved.activity?.skipReason, "no-writers");
    assert.equal(runSummary(out.out[0]).activity?.skipReason, "no-writers");
    assert.equal(fields(saved.report, "report").status, "not-published");
  }));

test("an alternate state directory keeps execution and publication with a printed and saved skip", () =>
  withFixture(async (fixture) => {
    const tracker = fakeTracker();
    const published: number[] = [];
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
              publish: async (request: { issue?: unknown }) => {
                published.push(Number(request.issue));
                return { status: "published", commentId: 1 };
              },
            },
          },
          discussionReader: async () => [],
        }),
      },
    );
    assert.equal(out.code, 0);
    assert.deepEqual(tracker.calls, []);
    assert.deepEqual(published, [7]);
    assert.match(out.err.join("\n"), /skipped \(alternate-state-directory/);
    const saved = parseRecord(
      await readFile(
        join(fixture.alternate, "github-o-r-issue-7.json"),
        "utf8",
      ),
    );
    assert.equal(saved.activity?.skipReason, "alternate-state-directory");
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
      }),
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
      },
    );
    assert.equal(out.code, 0);
    assert.deepEqual(tracker.calls, []);
    const saved = parseRecord(
      await readFile(
        join(fixture.alternate, "github-o-r-issue-7-lookalike.json"),
        "utf8",
      ),
    );
    assert.equal(saved.sourceAssociation, undefined);
    assert.equal(saved.activity?.skipReason, "missing-association");
  }));
