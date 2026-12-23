// A resume that names no source issue still takes the lease of the repository its saved run belongs to.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  abortedAtFailingChecks,
  coordinatorIdentity,
  implemented,
  task,
} from "./engine-fixtures.ts";
import { listLeases } from "./lease.ts";

interface RunContext {
  baseline?: boolean;
  currentHead?: string;
}

const unmanaged = (
  stateDirectory: string,
  source?: { repo: string; issue: number },
) => ({
  ...(source ? { source } : {}),
  skipReason: "fixture",
  createTracker: () => {
    throw new Error("an unmanaged run builds no tracker");
  },
  canonicalDirectory: stateDirectory,
});

test("a checks-only resume with no source takes the lease of its saved repository", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-resume-lease-"));
  const aborted = abortedAtFailingChecks();
  try {
    const failed = await runTask(
      task,
      {
        async run(phase: string, context: RunContext) {
          if (context.baseline) return { result: "passed" };
          if (phase === "implementation") return implemented("3".repeat(40));
          return aborted.failingChecks({
            result: "failed",
            findings: ["check failed"],
            diagnostics: [],
          });
        },
      },
      stateDirectory,
      {
        coordinatorIdentity,
        signal: aborted.signal,
        activity: unmanaged(stateDirectory, { repo: "Owner/Repo", issue: 7 }),
      },
    );
    assert.equal(failed.status, "checks-failed");
    const savedText = await readFile(
      join(stateDirectory, `${task.id}.json`),
      "utf8",
    );
    assert.match(savedText, /"sourceAssociation"/u);
    assert.match(savedText, /owner\/repo/iu);

    const held: string[][] = [];
    const completed = await runTask(
      task,
      {
        async run(phase: string, context: RunContext) {
          held.push(
            (await listLeases(stateDirectory)).map(({ path }) =>
              basename(path),
            ),
          );
          if (phase === "checks") return { result: "passed", diagnostics: [] };
          return { result: "reviewed", reviewedHead: context.currentHead };
        },
      },
      stateDirectory,
      {
        resumeChecks: true,
        coordinatorIdentity,
        intervention: "corrected isolated check path",
        activity: unmanaged(stateDirectory),
      },
    );
    assert.equal(completed.status, "human-review");
    assert.ok(held.length > 0);
    for (const leases of held)
      assert.deepEqual(leases, ["repo-lease.owner+repo.lock"]);
    assert.deepEqual(await listLeases(stateDirectory), []);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
