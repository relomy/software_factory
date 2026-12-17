// A GitHub 5xx on an idempotent unattended gh call (a read, a PUT or DELETE, an activity label add) is retried a
// bounded number of times before access stops (#972). A comment post is never retried: a second POST can duplicate it.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { createGhTracker } from "./gh.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

const serverError = (status: number) =>
  Object.assign(new Error(`gh: Service Unavailable (HTTP ${status})`), {
    exitCode: 1,
    status,
  });

// A stand-in gh that fails the first `failures` calls with `status`, then answers; it records every call and wait.
function flakyGithub(failures: number, status = 503) {
  const calls: string[] = [];
  const waits: number[] = [];
  return {
    calls,
    waits,
    gh: async (args: string[]) => {
      calls.push(args.join(" "));
      if (calls.length <= failures) throw serverError(status);
      return args.includes("--paginate") ? "[[]]" : "{}";
    },
    wait: async (ms: number) => {
      waits.push(ms);
    },
  };
}

for (const [name, args] of [
  ["a read", ["api", "repos/example/fixture/issues/1"]],
  ["a pull request view", ["pr", "view", "7", "--json", "headRefOid"]],
  [
    "a DELETE",
    [
      "api",
      "--method",
      "DELETE",
      "repos/example/fixture/issues/1/labels/agent%3Ain-progress",
    ],
  ],
] as const)
  test(`a GitHub 503 on ${name} is retried, and access stays open once it succeeds`, () =>
    fixture(async ({ fetch, args: runArgs, state }) => {
      const github = flakyGithub(2);
      const session = await unattendedWriterAccess(runArgs, {
        stateDirectory: state,
        fetch,
        gh: github.gh,
        wait: github.wait,
      });
      assert.equal(await session.gh([...args]), "{}");
      assert.equal(github.calls.length, 3);
      assert.equal(github.waits.length, 2);
      assert.equal(session.gitAccess.signal.aborted, false);
      await session.gh(["api", "repos/example/fixture/issues/2"]);
    }));

for (const status of [500, 502, 503, 504])
  test(`a GitHub ${status} that persists on an idempotent read stops access after a bounded number of attempts`, () =>
    fixture(async ({ fetch, args, state }) => {
      const github = flakyGithub(Number.POSITIVE_INFINITY, status);
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: github.gh,
        wait: github.wait,
      });
      await assert.rejects(
        session.gh(["api", "repos/example/fixture/issues/1"]),
        new RegExp(
          `^Error: Unattended GitHub access failed \\(HTTP status ${status}; gh api request\\); no further GitHub calls permitted$`,
          "u",
        ),
      );
      assert.equal(github.calls.length, 3);
      assert.equal(session.gitAccess.signal.aborted, true);
      await assert.rejects(
        session.gh(["api", "repos/example/fixture/issues/2"]),
        /stopped/u,
      );
      assert.equal(github.calls.length, 3);
    }));

test("a GitHub 503 on an activity label add is retried: adding a label twice leaves one label", () =>
  fixture(async ({ fetch, args, state }) => {
    const github = flakyGithub(0);
    let addFailures = 1;
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async (argv) => {
        if (argv.includes("POST") && addFailures-- > 0) {
          github.calls.push(argv.join(" "));
          throw serverError(503);
        }
        return github.gh(argv);
      },
      wait: github.wait,
    });
    const tracker = createGhTracker({
      secrets: session.secrets,
      repo: "example/fixture",
      gh: session.gh,
    });
    await tracker.addIssueLabel({
      repo: "example/fixture",
      issue: 1,
      label: "agent:needs-attention",
    });
    assert.equal(
      github.calls.filter((call) => call.includes("--method POST")).length,
      2,
    );
    assert.equal(session.gitAccess.signal.aborted, false);
  }));

test("a GitHub 503 on a comment post is not retried and stops access", () =>
  fixture(async ({ fetch, args, state }) => {
    const github = flakyGithub(0);
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async (argv) => {
        if (argv.includes("POST")) {
          github.calls.push(argv.join(" "));
          throw serverError(503);
        }
        return github.gh(argv);
      },
      wait: github.wait,
    });
    const tracker = createGhTracker({
      secrets: session.secrets,
      repo: "example/fixture",
      gh: session.gh,
    });
    await assert.rejects(
      tracker.postReviewComment({
        pullRequest: { number: 7 },
        marker: "<!-- m -->",
        body: "b",
      }),
      /HTTP status 503; gh issue comment post/u,
    );
    assert.equal(
      github.calls.filter((call) => call.includes("POST")).length,
      1,
    );
    assert.deepEqual(github.waits, []);
    assert.equal(session.gitAccess.signal.aborted, true);
  }));

for (const status of [401, 403, 404, 422])
  test(`a GitHub ${status} on a read is not retried`, () =>
    fixture(async ({ fetch, args, state }) => {
      const github = flakyGithub(Number.POSITIVE_INFINITY, status);
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: github.gh,
        wait: github.wait,
      });
      await assert.rejects(
        session.gh(["api", "repos/example/fixture/issues/1"]),
        new RegExp(`HTTP status ${status}`, "u"),
      );
      assert.equal(github.calls.length, 1);
      assert.deepEqual(github.waits, []);
    }));

test("an aborted call is not retried after a GitHub 503", () =>
  fixture(async ({ fetch, args, state }) => {
    const github = flakyGithub(Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async (argv) => {
        controller.abort(new Error("budget"));
        return github.gh(argv);
      },
      wait: github.wait,
    });
    await assert.rejects(
      session.gh(["api", "repos/example/fixture/issues/1"], {
        signal: controller.signal,
      }),
      /HTTP status 503/u,
    );
    assert.equal(github.calls.length, 1);
  }));
