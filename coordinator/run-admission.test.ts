import assert from "node:assert/strict";
import test from "node:test";
import { parseOptions, validateRunOptions } from "./cli-options.ts";
import { withSource } from "./cli-independent-task-fixtures.ts";
import { admitRun } from "./run-admission.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const dependencies = {
  fetchIssue: async () => ({ title: "Fixture", body: "Work", comments: [] }),
  setRequestSummary: () => {},
  summarizeInActions: false,
};

test("an implement admission is a run with its head: the starting commit", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture"
    );
    const options = parseOptions([
      "--issue",
      "7",
      "--repo",
      source,
      "--state-dir",
      stateDir,
    ]);
    validateRunOptions(options, { hasRequest: false });
    const admitted = await admitRun(options, undefined, dependencies);
    assert.equal(admitted.kind, "run");
    assert.equal(admitted.startingCommit, git(source, "rev-parse", "main"));
    assert.equal(admitted.task.input.head, admitted.startingCommit);
  }));

test("a review admission has no head until the pull request is read", () =>
  withSource(async ({ source, stateDir }) => {
    const options = parseOptions([
      "--review-pr",
      "5",
      "--repo",
      source,
      "--state-dir",
      stateDir,
    ]);
    validateRunOptions(options, { hasRequest: true });
    const request = { task: { id: "review-5", input: {} } };
    const admitted = await admitRun(options, request, dependencies);
    assert.equal(admitted.kind, "review");
    assert.equal(admitted.task.input.head, undefined);
  }));
