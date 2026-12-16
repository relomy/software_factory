// After unattended access stops on a GitHub 403 or 5xx, the credential still works, so the run can still bring its
// activity labels in line with its end (#972): `agent:in-progress` removed and `agent:needs-attention` added. Every
// other call stays stopped, and a stop that says the credential no longer works (a 401) permits no cleanup either.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import {
  synchronizeActivity,
  ATTENTION_LABEL,
  ACTIVITY_LABEL,
  pullRequestTarget,
} from "./activity.ts";
import { createActivityTracker, createGhTracker } from "./gh.ts";
import {
  fixture,
  SYNTHETIC_APP_TOKEN,
  unattendedWriterAccess,
  type UnattendedFixture,
} from "./unattended-fixture.ts";

const REPO = "example/fixture";
const PULL_REQUEST = 986;

// A stand-in GitHub holding one pull request's labels. A comment post fails with `stopStatus`, as GitHub refuses a
// comment on a locked pull request (403) or fails it (5xx); label calls change the labels.
function labelledGithub(stopStatus: number) {
  const labels = new Set([ACTIVITY_LABEL]);
  const calls: string[] = [];
  const gh = async (args: string[], options: { input?: string } = {}) => {
    const command = args.join(" ");
    calls.push(command);
    if (command.includes("/comments") && command.includes("POST"))
      throw Object.assign(new Error(`gh: refused (HTTP ${stopStatus})`), {
        exitCode: 1,
        status: stopStatus,
        ...(stopStatus === 403 ? { githubMessage: "Issue is locked" } : {}),
      });
    if (command.includes("/comments")) return "[[]]";
    if (command.includes(`issues/${PULL_REQUEST}/labels?`))
      return JSON.stringify([[...labels].map((name) => ({ name }))]);
    if (command.includes("--method POST")) {
      const added = JSON.parse(options.input ?? "{}") as { labels: string[] };
      for (const label of added.labels) labels.add(label);
      return "[]";
    }
    if (command.includes("--method DELETE")) {
      labels.delete(decodeURIComponent(args.at(-1)!.split("/").at(-1)!));
      return "[]";
    }
    return "{}";
  };
  return { labels, calls, gh };
}

// Syncs one label of the pull request to `desired` through the stopped session's tracker, as `finalize` does.
function syncLabel(
  tracker: ReturnType<typeof createGhTracker>,
  label: string,
  desired: "present" | "absent",
) {
  return synchronizeActivity({
    createTracker: () => tracker,
    loadFacts: async () => ({
      target: { repo: REPO, number: PULL_REQUEST },
      desired,
    }),
    record: () => {},
    label,
  });
}

async function stoppedSession(
  status: number,
  { fetch, args, state }: UnattendedFixture,
  { failDelete }: { failDelete?: number } = {},
) {
  const github = labelledGithub(status);
  const session = await unattendedWriterAccess(args, {
    stateDirectory: state,
    fetch,
    gh: async (argv, options) => {
      if (failDelete && argv.includes("DELETE"))
        throw Object.assign(new Error(`HTTP ${failDelete}`), {
          exitCode: 1,
          status: failDelete,
          githubMessage: `Label removal is forbidden for ${SYNTHETIC_APP_TOKEN}`,
          documentationUrl: "https://docs.github.com/rest/issues/labels",
        });
      return github.gh(argv, options);
    },
    wait: async () => {},
  });
  const comments = createGhTracker({
    secrets: session.secrets,
    repo: REPO,
    gh: session.gh,
  });
  await assert.rejects(
    comments.postReviewComment({
      pullRequest: { number: PULL_REQUEST },
      marker: "<!-- m -->",
      body: "b",
    }),
    new RegExp(`HTTP status ${status}`, "u"),
  );
  assert.equal(session.gitAccess.signal.aborted, true);
  const { tracker } = await createActivityTracker({
    target: pullRequestTarget(REPO, PULL_REQUEST),
    session,
  });
  return { github, session, tracker };
}

for (const status of [403, 503])
  test(`after a GitHub ${status} stop, agent:in-progress is removed and agent:needs-attention added; nothing else is permitted`, () =>
    fixture(async (f) => {
      const { github, session, tracker } = await stoppedSession(status, f);
      assert.deepEqual(await syncLabel(tracker, ACTIVITY_LABEL, "absent"), {
        status: "confirmed",
      });
      assert.deepEqual(await syncLabel(tracker, ATTENTION_LABEL, "present"), {
        status: "confirmed",
      });
      assert.deepEqual([...github.labels], [ATTENTION_LABEL]);
      const before = github.calls.length;
      await assert.rejects(
        tracker.postReviewComment({
          pullRequest: { number: PULL_REQUEST },
          marker: "<!-- m -->",
          body: "b",
        }),
        new RegExp(`stopped after HTTP status ${status}`, "u"),
      );
      await assert.rejects(
        session.gh(["pr", "view", String(PULL_REQUEST)]),
        /stopped/u,
      );
      // A label other than the two activity labels is no cleanup.
      await assert.rejects(
        tracker.addIssueLabel({
          repo: REPO,
          issue: PULL_REQUEST,
          label: "release",
        }),
        /stopped/u,
      );
      assert.equal(github.calls.length, before);
    }));

test("after a GitHub 401 stop, the label cleanup is refused too", () =>
  fixture(async (f) => {
    const { github, tracker } = await stoppedSession(401, f);
    const before = github.calls.length;
    const removal = await syncLabel(tracker, ACTIVITY_LABEL, "absent");
    assert.equal(removal.status, "failed");
    assert.match(removal.detail ?? "", /stopped after HTTP status 401/u);
    assert.equal(github.calls.length, before);
    assert.deepEqual([...github.labels], [ACTIVITY_LABEL]);
  }));

test("a stopped session refuses admission label writes and cleanup outside its activity target", () =>
  fixture(async (f) => {
    const { github, session, tracker } = await stoppedSession(503, f);
    const before = github.calls.length;
    const target = { repo: REPO, issue: PULL_REQUEST };
    const stopped = /stopped after HTTP status 503/u;
    await assert.rejects(
      tracker.addIssueLabel({ ...target, label: ACTIVITY_LABEL }),
      stopped,
    );
    await assert.rejects(
      tracker.removeIssueLabel({ ...target, label: ATTENTION_LABEL }),
      stopped,
    );
    await assert.rejects(
      tracker.removeIssueLabel({
        repo: REPO,
        issue: PULL_REQUEST + 1,
        label: ACTIVITY_LABEL,
      }),
      stopped,
    );
    const activityGh = session.activityGh?.(target);
    assert.ok(activityGh);
    await assert.rejects(
      activityGh(
        [
          "api",
          "--method",
          "POST",
          `repos/${REPO}/issues/${PULL_REQUEST}/comments`,
        ],
        {
          operation: "activity label add",
          activityLabel: ATTENTION_LABEL,
          input: JSON.stringify({ body: "unexpected comment" }),
        },
      ),
      stopped,
    );
    assert.equal(github.calls.length, before);
    assert.deepEqual([...github.labels], [ACTIVITY_LABEL]);
  }));

test("a failed label cleanup keeps the stop's first reason", () =>
  fixture(async (f) => {
    const { tracker, session } = await stoppedSession(403, f, {
      failDelete: 502,
    });
    const removal = await syncLabel(tracker, ACTIVITY_LABEL, "absent");
    assert.equal(removal.status, "failed");
    assert.match(removal.detail ?? "", /HTTP status 502/u);
    await assert.rejects(
      session.gh(["api", "repos/example/fixture/issues/986"]),
      /stopped after HTTP status 403: .*Issue is locked/u,
    );
  }));

test("a cleanup 403 gives the scrubbed request and GitHub reason and preserves the original stop", () =>
  fixture(async (f) => {
    const { tracker, session } = await stoppedSession(503, f, {
      failDelete: 403,
    });
    await assert.rejects(
      tracker.removeIssueLabel({
        repo: REPO,
        issue: PULL_REQUEST,
        label: ACTIVITY_LABEL,
      }),
      {
        message:
          "Unattended GitHub label cleanup failed (HTTP status 403; gh activity label remove; DELETE repos/example/fixture/issues/986/labels/agent%3Ain-progress; message: Label removal is forbidden for [REDACTED]; documentation: https://docs.github.com/rest/issues/labels); access stays stopped",
      },
    );
    await assert.rejects(
      session.gh(["api", "repos/example/fixture/issues/986"]),
      /stopped after HTTP status 503: gh issue comment post/u,
    );
  }));
