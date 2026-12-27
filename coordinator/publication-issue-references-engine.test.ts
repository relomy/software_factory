// The issue-reference repair through the publication seam: a run whose model wrote an unmarked reference or a comma
// list sends the repaired body when it opens the draft and when its review edits the body, and the run report lists
// each repair as a warning. A fake tracker records what it was sent; never GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { directPushPublisher } from "./direct-push-fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import {
  commitChange,
  coordinatorIdentity,
  environment,
  fakeTracker,
  task,
} from "./publication-fixtures.ts";
import type { Call } from "./publication-fixtures.ts";
import { prTextFields } from "./pull-request-text-fixtures.ts";
import { buildRunReport } from "./report.ts";
import type { RunReportState } from "./report.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const options = (work: string, calls: Call[]) => ({
  coordinatorIdentity,
  startFromMain: { repositoryPath: work },
  publication: {
    git: directPushPublisher({ secrets: () => [], repositoryPath: work }),
    tracker: {
      ...fakeTracker(calls),
      async updatePullRequest(args: Record<string, unknown>) {
        calls.push(["update", args]);
      },
    },
  },
});

const sentBody = (calls: Call[], kind: string) =>
  calls.find(([name]) => name === kind)![1].body as string;

const warning = (original: string, repaired: string) =>
  `Repaired the pull request body's issue reference: "${original}" became "${repaired}".`;

test("the body sent when the draft opens has its bare reference and comma list repaired, and the report warns of each", () =>
  environment(async ({ work, stateDirectory }) => {
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const calls: Call[] = [];
    const runner = {
      async run(phase: string, context: { currentHead: string }) {
        if (phase === "implementation")
          return {
            result: "implemented",
            head,
            ...prTextFields,
            prSummary:
              "Part of #988, #729. See #31 for the background.\n\n```text\nsave\n```",
          };
        if (phase === "checks") return { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: context.currentHead,
        };
      },
    };

    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, calls),
    );

    const body = sentBody(calls, "create");
    assert.match(
      body,
      /Part of #988\. Part of #729\. See Refs #31 for the background\./u,
    );
    assert.doesNotMatch(body, /#988, #729/u);
    const report = buildRunReport(state as RunReportState);
    assert.match(report, /Warnings:/u);
    assert.ok(
      report.includes(
        `- ${warning("Part of #988, #729", "Part of #988. Part of #729")}`,
      ),
    );
    assert.ok(report.includes(`- ${warning("#31", "Refs #31")}`));
  }));

test("a run whose body already passes sends it unchanged and the report has no warnings", () =>
  environment(async ({ work, stateDirectory }) => {
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const calls: Call[] = [];
    const runner = {
      async run(phase: string, context: { currentHead: string }) {
        if (phase === "implementation")
          return {
            result: "implemented",
            head,
            ...prTextFields,
            prSummary: "Refs #986. Refs #972.\n\n```text\nsave\n```",
          };
        if (phase === "checks") return { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: context.currentHead,
          head: context.currentHead,
        };
      },
    };
    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, calls),
    );
    assert.match(sentBody(calls, "create"), /Refs #986\. Refs #972\./u);
    assert.doesNotMatch(buildRunReport(state as RunReportState), /Warnings:/u);
  }));

test("a review that edits the body has its comma list repaired in the update, and the report warns of it", () =>
  environment(async ({ work, stateDirectory }) => {
    git(work, "checkout", "-q", "-b", "impl");
    const head = await commitChange(work, "two\n");
    const calls: Call[] = [];
    const runner = {
      async run(phase: string) {
        if (phase === "implementation")
          return { result: "implemented", head, ...prTextFields };
        if (phase === "checks") return { result: "passed" };
        return {
          result: "reviewed",
          reviewedHead: head,
          head: await commitChange(work, "three\n"),
          prSummary: "Refs #986, #972.\n\n```text\nsave\n```",
          prEvidence: prTextFields.prEvidence,
          prMergeDanger: prTextFields.prMergeDanger,
        };
      },
    };

    const state = await runTask(
      task,
      runner,
      stateDirectory,
      options(work, calls),
    );

    const body = sentBody(calls, "update");
    assert.match(body, /Refs #986\. Refs #972\./u);
    assert.doesNotMatch(body, /#986, #972/u);
    assert.ok(
      buildRunReport(state as RunReportState).includes(
        `- ${warning("Refs #986, #972", "Refs #986. Refs #972")}`,
      ),
    );
  }));
