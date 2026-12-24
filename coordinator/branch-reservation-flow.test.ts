// `runTask` reserves the task branch right after the run repository is initialized, before any model phase.
import assert from "node:assert/strict";
import test from "node:test";
import { activityFor } from "./activity-run-fixture.ts";
import { fakeTracker } from "./activity-typed-fixtures.ts";
import { runTask } from "./engine.ts";
import { routeImplementRequest } from "./implement-routing.ts";
import {
  coordinatorIdentity,
  task,
  withEnvironment,
} from "./engine-run-repository-fixtures.ts";
import type { RunRepositoryMetadata } from "./run-repository.ts";

for (const failure of [true, false])
  test(`a ${failure ? "failed" : "made"} reservation ${failure ? "ends the run accepted, before any phase" : "is recorded before the first phase"}`, () =>
    withEnvironment(async ({ stateDirectory, source, metadata }) => {
      const order: string[] = [];
      const tracker = fakeTracker({ labels: ["bug"] });
      const reports: string[] = [];
      const issueTask = { ...task, input: { comments: [] } };
      const state = await runTask(
        issueTask,
        {
          async run(phase: string) {
            order.push(phase);
            return phase === "implementation"
              ? { result: "blocked", blocker: "stop here" }
              : { result: "passed" };
          },
        },
        stateDirectory,
        {
          coordinatorIdentity,
          diagnosticsRunId: "123e4567-e89b-12d3-a456-426614174000",
          report: {
            repo: "o/r",
            issue: 7,
            reporter: {
              async publish({ body }: { body: string }) {
                reports.push(body);
                return { status: "published", commentId: 42 };
              },
            },
          },
          startFromMain: { repositoryPath: source },
          async initializeRunRepository({
            record,
          }: {
            record: (metadata: RunRepositoryMetadata) => Promise<unknown>;
          }) {
            order.push("initialize");
            await record(metadata);
          },
          publication: {
            git: {
              async reserveBranch(request: { branch: string }) {
                order.push(`reserve ${request.branch}`);
                return failure
                  ? { outcome: "failed" as const, error: "git push; refused" }
                  : { outcome: "reserved" as const };
              },
            },
          } as never,
          activity: activityFor(stateDirectory, tracker, {
            clearAttention: true,
          }).activity,
        },
      );
      if (failure) {
        assert.deepEqual(order, [
          "initialize",
          "reserve factory/independent-task",
        ]);
        assert.deepEqual(tracker.labels, ["bug", "agent:needs-attention"]);
        assert.equal(state.status, "failed");
        assert.equal(state.failedStage, "branch-reservation");
        assert.equal(reports.length, 1);
        assert.match(reports[0]!, /git push; refused/u);
        // Reapplying `agent:implement` with this record starts a retry.
        assert.deepEqual(routeImplementRequest(state, { task: issueTask }), {
          route: "retry",
          basis: "failed",
        });
      } else {
        assert.deepEqual(order.slice(0, 3), [
          "initialize",
          "reserve factory/independent-task",
          "implementation",
        ]);
        assert.equal(state.branchReserved, true);
      }
    }));
