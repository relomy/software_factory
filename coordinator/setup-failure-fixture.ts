import { readFile } from "node:fs/promises";
import { join } from "node:path";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize Git env scrubbing for the scratch repositories.
import "./test-git-env.ts";
import { runTask } from "./engine.ts";
import { issueTaskId } from "./issue-task.ts";
import { initializeRunRepository } from "./run-repository.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const identity = { commit: "a".repeat(40), dirty: false, dirtyDigest: null };

/**
 * The run record an issue run saves when setup fails before the first turn, as the coordinator writes it: a real run
 * through `runTask` and `initializeRunRepository` whose runner fails with a setup failure. The record is then
 * rewritten as the older writer saved it, without the `sourceAssociation` that writer never persisted. `root` holds
 * the run's state and storage; `source` is a scratch checkout with a commit on `main`.
 */
export async function savedSetupFailure({
  root,
  source,
  repo,
  issue,
  diagnosticsRunId,
}: {
  root: string;
  source: string;
  repo: string;
  issue: number;
  diagnosticsRunId: string;
}) {
  const stateDirectory = join(root, "saved-state");
  const task = {
    id: issueTaskId(repo.replaceAll("/", "-"), issue),
    title: "Issue",
    request: "Do work",
    input: { comments: [] as string[] },
  };
  const state = await runTask(
    task,
    {
      run: () =>
        Promise.reject(
          Object.assign(new Error("uv 0.14.0 is outside the constraint"), {
            setupFailure: {
              command: "uv sync",
              exitCode: 1,
              timedOut: false,
              output: "",
            },
          }),
        ),
    } as never,
    stateDirectory,
    {
      coordinatorIdentity: identity,
      startFromMain: { repositoryPath: source },
      diagnosticsRunId,
      activity: {
        canonicalDirectory: stateDirectory,
        source: { repo, issue },
        createTracker: () => ({}),
      } as never,
      initializeRunRepository: ({ startingCommit, record }) =>
        initializeRunRepository({
          sourcePath: source,
          startingCommit,
          runId: diagnosticsRunId,
          taskId: task.id,
          taskRef: `refs/heads/factory/${task.id}`,
          directory: join(root, "run-storage"),
          git,
          record,
        }),
    },
  );
  if (state.status !== "checks-failed")
    throw new Error(`Expected a setup failure, saved ${state.status}`);
  const saved = JSON.parse(
    await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
  ) as Record<string, unknown>;
  delete saved.sourceAssociation;
  return { taskId: task.id, record: saved };
}
