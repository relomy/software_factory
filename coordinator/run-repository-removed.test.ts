// What reads a run's repository later finds it gone when `prune --remove-checkouts` removed it: the reopen and
// reconcile checks say so by name instead of failing with an I/O error (the publication summary's case is in
// `publication-summary.test.ts`).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { hostGit } from "./host-git.ts";
import {
  reconcileRunRepository,
  reopenRunRepository,
} from "./run-repository.ts";

const head = "a".repeat(40);
const gone = (directory: string) => ({
  version: 1,
  status: "initialized",
  repositoryPath: join(directory, "runtime", "run", "repository"),
  startingCommit: head,
  currentHead: head,
  taskRef: "refs/heads/factory/issue-8",
});
const MESSAGE =
  /checkout no longer exists.*prune --remove-checkouts.*retry starts a new run repository/su;

test("reopening and reconciling a removed run repository name the removal", () => {
  const metadata = gone("/nonexistent-state");
  assert.throws(() => reopenRunRepository(metadata, { git: hostGit }), MESSAGE);
  assert.throws(
    () => reconcileRunRepository(metadata, { git: hostGit }),
    MESSAGE,
  );
});
