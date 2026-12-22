import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { routeImplementRequest } from "./implement-routing.ts";
import { issueTaskId } from "./issue-task.ts";
import { retryProblem } from "./retry.ts";
import type { RetryCandidate } from "./retry.ts";
import { savedSetupFailure } from "./setup-failure-fixture.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// The record a real setup failure saves, rewritten as the older writer saved it (no source association).
const root = await mkdtemp(join(tmpdir(), "retry-association-"));
after(() => rm(root, { recursive: true, force: true }));
const source = join(root, "source");
createScratchRepo(source);
await writeFile(join(source, "file"), "main\n");
git(source, "add", ".");
git(source, "commit", "-q", "-m", "main");
const failure = await savedSetupFailure({
  root,
  source,
  repo: "owner/repo",
  issue: 1,
  diagnosticsRunId: "123e4567-e89b-12d3-a456-426614174000",
});
const head = failure.record.startingCommit as string;
const checkout = realpathSync(source);
const trusted = { repo: "owner/repo", issue: 1, sourcePath: checkout };
const savedRepository = failure.record.runRepository as Record<string, unknown>;

function legacy(extra: Record<string, unknown> = {}): RetryCandidate {
  return { ...failure.record, ...extra } as RetryCandidate;
}
// The saved run repository with some of its fields replaced; a `undefined` value removes the field.
function repository(patch: Record<string, unknown>) {
  return { runRepository: { ...savedRepository, ...patch } };
}
const options = { trusted, task: { input: { head, comments: [] } } };

test("an explicit retry recovers the association a setup failure never saved", () => {
  assert.deepEqual(retryProblem(legacy(), options), {
    basis: "setup",
    recoveredAssociation: { repo: trusted.repo, issue: trusted.issue },
  });
  assert.deepEqual(routeImplementRequest(legacy(), options), {
    route: "retry",
    basis: "setup",
  });
});

test("without a trusted request the missing association stays unavailable", () => {
  assert.equal(
    retryProblem(legacy(), { task: options.task }).refusal,
    "unavailable-record",
  );
});

test("conflicting or ambiguous identity is refused with a next step", () => {
  const cases: Array<[string, RetryCandidate]> = [
    ["another task id", legacy({ taskId: issueTaskId("owner-repo", 2) })],
    [
      "another saved target",
      legacy({
        activityTarget: { repo: "owner/other", number: 1, kind: "issue" },
      }),
    ],
    ["another checkout", legacy(repository({ sourcePath: "/work/elsewhere" }))],
    ["no saved checkout", legacy(repository({ sourcePath: undefined }))],
    ["no branch evidence", legacy(repository({ taskRef: undefined }))],
    [
      "another branch",
      legacy(repository({ taskRef: "refs/heads/factory/other" })),
    ],
  ];
  for (const [name, saved] of cases) {
    const decision = retryProblem(saved, options);
    assert.equal(decision.refusal, "unavailable-record", name);
    assert.match(decision.message!, /identity/u, name);
    const routed = routeImplementRequest(saved, options);
    assert.equal(routed.route, "refuse", name);
    assert.match(
      routed.code === "unavailable-record" ? routed.message : "",
      /inspect/iu,
      name,
    );
  }
});

test("a repository whose task id collides with the saved one is not recovered", () => {
  // `issueTaskId` folds case and punctuation, so these two repositories share one task id.
  for (const [savedRepo, requested] of [
    ["foo-bar/baz", "foo/bar-baz"],
    ["owner/re_po", "owner/re-po"],
    ["owner/re.po", "owner/re-po"],
  ]) {
    const id = issueTaskId(savedRepo!.replaceAll("/", "-"), 1);
    assert.equal(id, issueTaskId(requested!.replaceAll("/", "-"), 1));
    const decision = retryProblem(
      legacy({
        taskId: id,
        ...repository({ taskRef: `refs/heads/factory/${id}` }),
      }),
      {
        task: options.task,
        trusted: { repo: requested!, issue: 1, sourcePath: "/work/other" },
      },
    );
    assert.equal(decision.refusal, "unavailable-record", savedRepo);
  }
});

test("recovery applies only to a setup failure on the starting commit", () => {
  for (const saved of [
    legacy({ failedStage: undefined, setupFailure: undefined }),
    legacy({ currentHead: "b".repeat(40) }),
    legacy({
      status: "needs-human",
      reasonKind: "question",
      failedStage: undefined,
      setupFailure: undefined,
    }),
  ])
    assert.equal(retryProblem(saved, options).refusal, "unavailable-record");
});

test("recovery keeps the cleanup, publication and retry cap guards", () => {
  assert.equal(
    retryProblem(legacy({ cleanupError: "x" }), options).refusal,
    "cleanup-unconfirmed",
  );
  assert.equal(
    retryProblem(legacy({ publication: {} }), options).refusal,
    "not-retryable",
  );
  assert.equal(
    retryProblem(legacy({ runNumber: 3 }), options).refusal,
    "cap-reached",
  );
});
