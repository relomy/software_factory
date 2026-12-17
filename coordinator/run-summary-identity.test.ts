// The summary's identity fields (#1122): `schemaVersion`, `target` and `operation`, which tools outside the coordinator
// read. These tests pin their names and value shapes; renaming or removing one means bumping the schema version.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { quiet, runners, withSource } from "./cli-independent-task-fixtures.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import {
  runCli,
  savedRecord,
  withReviewRequest,
} from "./review-request-fixture.ts";
import {
  buildRunSummary,
  implementSummaryFacts,
  RUN_SUMMARY_SCHEMA_VERSION,
} from "./run-summary.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const only = async (directory: string) => {
  const [name, ...rest] = (await readdir(directory)).filter((file) =>
    /^run-summary-.+\.json$/u.test(file),
  );
  assert.ok(name && rest.length === 0, "exactly one summary");
  return JSON.parse(await readFile(join(directory, name), "utf8")) as Record<
    string,
    unknown
  >;
};

const pullUrl = "https://github.com/Example/Fixture/pull/7";

const fetchIssue = async () => ({
  title: "Fixture",
  body: "Work",
  comments: [],
  url: "https://github.com/Example/Fixture/issues/7",
});

test("an Implement run's summary names its repository in canonical case, its issue number and the operation", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/Example/Fixture",
    );
    await quiet(
      ["run", "--repo", source, "--issue", "7", "--state-dir", stateDir],
      { ...runners(), fetchIssue } as never,
    );
    const [task] = await readdir(join(stateDir, "diagnostics"));
    const summary = await only(join(stateDir, "diagnostics", task!));
    assert.equal(summary.schemaVersion, RUN_SUMMARY_SCHEMA_VERSION);
    assert.equal(RUN_SUMMARY_SCHEMA_VERSION, 1);
    assert.deepEqual(summary.target, { repo: "Example/Fixture", number: 7 });
    assert.equal(summary.operation, "implement");
  }));

test("a Review's summary names the reviewed pull request in canonical case and the operation", () =>
  withReviewRequest(
    {
      record: (head) =>
        savedRecord(head, {
          sourceAssociation: { repo: "Example/Fixture", issue: 12 },
          publication: {
            branch: "factory/impl-1",
            commit: head,
            startingCommit: head,
            pullRequest: { number: 7, url: pullUrl, draft: true },
          },
        }),
      pr: { url: pullUrl },
    },
    async ({ root, repository, deps, canonical, args }) => {
      // The origin path names the repository in mixed case, as a real origin URL can.
      await mkdir(join(root, "github.com", "Example"), { recursive: true });
      const moved = join(root, "github.com", "Example", "Fixture.git");
      await rename(join(root, "github.com", "o", "r.git"), moved);
      git(repository, "remote", "set-url", "origin", moved);
      const out = await runCli(args(), deps);
      assert.equal(out.thrown, undefined);
      const [task] = await readdir(join(canonical, "diagnostics"));
      const summary = await only(join(canonical, "diagnostics", task!));
      assert.equal(summary.schemaVersion, 1);
      assert.deepEqual(summary.target, { repo: "Example/Fixture", number: 7 });
      assert.equal(summary.operation, "review");
    },
  ));

// Limitation: the source association is lower-cased where it is parsed, and the canonical case is only known to GitHub,
// so a source issue in another repository is named in lower case. The README says so.
test("a source issue in another repository is named in the lower case the run records", () =>
  withSource(async ({ source, stateDir, args }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/Example/Fixture",
    );
    await quiet(args("--source-issue", "Other/Thing#3"), {
      ...runners(),
      fetchIssue,
    } as never);
    const [task] = await readdir(join(stateDir, "diagnostics"));
    const summary = await only(join(stateDir, "diagnostics", task!));
    assert.deepEqual(summary.target, { repo: "other/thing", number: 3 });
  }));

test("an Explore run's summary names its repository, its issue and the operation", async (t) => {
  const f = await exploreFixture(t);
  // The origin names the repository in mixed case; the summary keeps it.
  git(
    f.args[f.args.indexOf("--repo") + 1]!,
    "remote",
    "set-url",
    "origin",
    "https://github.com/Owner/Project.git",
  );
  const directory = join(f.args[2]!, "state");
  const { main } = await import("./cli.ts");
  await main(f.args, f.dependencies);
  const { runId } = await f.saved();
  const summary = await only(join(directory, "diagnostics", runId));
  assert.equal(summary.schemaVersion, 1);
  assert.deepEqual(summary.target, {
    repo: "Owner/Project",
    number: Number(f.args[f.args.indexOf("--issue") + 1]),
  });
  assert.equal(summary.operation, "explore");
});

test("a run refused at admission has no phases and no outcome but still names its target and operation", async () => {
  const summary = await buildRunSummary({
    runId: "r1",
    revision: { coordinatorCommit: "abc", coordinatorDirty: false },
    ...implementSummaryFacts(
      { repositoryPath: "/checkout" },
      { repo: "example/fixture", issue: 7 },
      () => "Example/Fixture",
    ),
    outcome: null,
    phases: [],
    diagnosticsDirectory: "/nowhere",
  });
  assert.deepEqual(summary, {
    schemaVersion: 1,
    runId: "r1",
    coordinatorCommit: "abc",
    coordinatorDirty: false,
    target: { repo: "Example/Fixture", number: 7 },
    operation: "implement",
    outcome: null,
    phases: [],
  });
});
