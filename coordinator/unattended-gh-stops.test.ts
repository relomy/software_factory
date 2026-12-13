// Which unattended gh failures stop later access: activity label HTTP statuses, and a cross-repository Explore reference.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { createGhTracker, createGhRunner } from "./gh.ts";
import { createExploreGithub } from "./explore.ts";
import { loadExploreReferences } from "./explore-context.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

for (const [label, status] of [
  ["release", 404],
  ["agent:in-progress", 403],
] satisfies [string, number][])
  test(`activity label ${label} HTTP ${status} still stops unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          throw Object.assign(
            new Error(`gh api failed (exit 1): HTTP ${status}`),
            { exitCode: 1, status },
          );
        },
      });
      const tracker = createGhTracker({
        secrets: session.secrets,
        repo: "o/r",
        gh: session.gh,
      });
      await assert.rejects(
        tracker.addIssueLabel({ repo: "o/r", issue: 7, label }),
        new RegExp(`HTTP status ${status}`),
      );
      await assert.rejects(session.gh(["pr", "view"]), /stopped/u);
      assert.equal(session.gitAccess.signal.aborted, true);
    }));

test("real gh 404s on activity label existence reads leave unattended access open", () =>
  fixture(async ({ fetch, args, state, root }) => {
    const script = join(root, "gh-404");
    await writeFile(
      script,
      `#!${process.execPath}\nconst args = process.argv.slice(2).join(' ');\nif (args.includes('/labels/agent%3A')) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }\nconsole.log('{}');\n`,
    );
    await chmod(script, 0o700);
    const runner = createGhRunner({ command: script });
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: runner,
    });
    const tracker = createGhTracker({
      secrets: () => [],
      repo: "example/fixture",
      gh: session.gh,
    });
    for (const label of ["agent:in-progress", "agent:needs-attention"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep each label request ordered through one unattended session.
      await assert.rejects(
        tracker.addIssueLabel({ repo: "example/fixture", issue: 1, label }),
        (error: Error) => {
          assert.match(error.message, new RegExp(label));
          assert.match(error.message, /gh label create/);
          return true;
        },
      );
    }
    assert.equal(session.gitAccess.signal.aborted, false);
    await session.gh(["api", "repos/example/fixture/issues/1/comments"]);
  }));

for (const status of [403, 500])
  test(`activity label existence HTTP ${status} still stops unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), {
            status,
            exitCode: 1,
          });
        },
        // A 500 on this read is retried first (`unattended-gh-retry.test.ts`); no real pause.
        wait: async () => {},
      });
      const tracker = createGhTracker({
        secrets: session.secrets,
        repo: "o/r",
        gh: session.gh,
      });
      await assert.rejects(
        tracker.addIssueLabel({
          repo: "o/r",
          issue: 7,
          label: "agent:in-progress",
        }),
        new RegExp(`HTTP status ${status}`),
      );
      assert.equal(session.gitAccess.signal.aborted, true);
      await assert.rejects(session.gh(["api", "later call"]), /stopped/u);
    }));

for (const operation of ["add", "remove"])
  test(`activity label ${operation} HTTP 404 leaves unattended access open`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async (argv) => {
          const command = argv.join(" ");
          if (
            command.includes("/labels/agent%3A") &&
            !command.includes("issues/1/labels")
          )
            return "{}";
          if (
            command.includes("--method POST") ||
            command.includes("--method DELETE")
          )
            throw Object.assign(new Error("HTTP 404"), {
              status: 404,
              exitCode: 1,
            });
          return "{}";
        },
      });
      const tracker = createGhTracker({
        secrets: () => [],
        repo: "example/fixture",
        gh: session.gh,
      });
      const request =
        operation === "add"
          ? tracker.addIssueLabel({
              repo: "example/fixture",
              issue: 1,
              label: "agent:in-progress",
            })
          : tracker.removeIssueLabel({
              repo: "example/fixture",
              issue: 1,
              label: "agent:in-progress",
            });
      await assert.rejects(
        request,
        operation === "add"
          ? /could not be added/
          : /may not be on the issue or may not exist/,
      );
      assert.equal(session.gitAccess.signal.aborted, false);
      await session.gh(["api", "later call"]);
    }));

test("activity label HTTP 401 still stops unattended access", () =>
  fixture(async ({ fetch, args, state }) => {
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async () => {
        throw Object.assign(new Error("gh: Bad credentials (HTTP 401)"), {
          status: 401,
          exitCode: 1,
        });
      },
    });
    const tracker = createGhTracker({
      secrets: () => [],
      repo: "example/fixture",
      gh: session.gh,
    });
    await assert.rejects(
      tracker.addIssueLabel({
        repo: "example/fixture",
        issue: 1,
        label: "agent:in-progress",
      }),
      /HTTP status 401/,
    );
    assert.equal(session.gitAccess.signal.aborted, true);
  }));

test("an unattended Explore reference to another repository issues no gh call and leaves access active (#232)", () =>
  fixture(async ({ fetch, args, state }) => {
    const calls: string[] = [];
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async (argv) => {
        assert.ok(argv[1] !== undefined);
        calls.push(argv[1]);
        // The unattended token is scoped to this repository only.
        if (!argv[1].toLowerCase().startsWith("repos/example/fixture/"))
          throw Object.assign(new Error("Not Found"), { exitCode: 1 });
        return argv.includes("--paginate")
          ? JSON.stringify([[]])
          : JSON.stringify({
              number: 7,
              title: "Own",
              body: "x",
              comments: 0,
              user: { login: "operator" },
              author_association: "OWNER",
            });
      },
    });
    const github = await createExploreGithub({
      repo: "example/fixture",
      session,
    });
    const context: {
      references: { url: string; status: string; reason: string }[];
      additionalOmissions: number;
    } = { references: [], additionalOmissions: 0 };
    await loadExploreReferences({
      repo: "example/fixture",
      head: "abc",
      issue: { number: 1, body: "See relomy/other#217 and Example/Fixture#7." },
      comments: [],
      github,
      bounded: (read: () => unknown) => read(),
      context,
    });
    assert.deepEqual(
      context.references.map((reference) => reference.status),
      ["out-of-scope", "read"],
    );
    assert.ok(calls.every((endpoint) => !endpoint.includes("relomy/other")));
    // A cross-repository reference must not trip the credential-rejection stop.
    session.gitAccess.assertActive();
    assert.equal(
      await session.gh(["api", "repos/example/fixture/issues/7"]),
      JSON.stringify({
        number: 7,
        title: "Own",
        body: "x",
        comments: 0,
        user: { login: "operator" },
        author_association: "OWNER",
      }),
    );
  }));

const TOKEN_SHAPED = "ghs_0123456789abcdefghijklmnopqrstuvwxyzAB";

test("a 403 on the review-comment POST names its operation, endpoint and GitHub's reason, and still stops access", () =>
  fixture(async ({ fetch, args, state }) => {
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async (commandArgs) => {
        if (commandArgs.includes("--paginate")) return "[[]]";
        throw Object.assign(
          new Error(
            `gh api failed (exit 1): ${TOKEN_SHAPED} Resource not accessible (HTTP 403)`,
          ),
          {
            exitCode: 1,
            status: 403,
            githubMessage: `Resource not accessible by integration ${TOKEN_SHAPED}`,
            documentationUrl: "https://docs.github.com/rest/issues/comments",
          },
        );
      },
    });
    const tracker = createGhTracker({
      secrets: session.secrets,
      repo: "o/r",
      gh: session.gh,
    });
    await assert.rejects(
      tracker.postReviewComment({
        pullRequest: { number: 986 },
        marker: "<!-- m -->",
        body: "b",
      }),
      (error: Error) => {
        assert.match(error.message, /HTTP status 403/u);
        assert.match(error.message, /issue comment post/u);
        assert.match(error.message, /POST repos\/o\/r\/issues\/986\/comments/u);
        assert.match(error.message, /Resource not accessible by integration/u);
        assert.match(
          error.message,
          /docs\.github\.com\/rest\/issues\/comments/u,
        );
        assert.doesNotMatch(error.message, new RegExp(TOKEN_SHAPED));
        assert.doesNotMatch(error.message, /ghs_/u);
        return true;
      },
    );
    assert.equal(session.gitAccess.signal.aborted, true);
    await assert.rejects(session.gh(["api", "later call"]), (error: Error) => {
      assert.match(error.message, /stopped/u);
      assert.match(error.message, /Resource not accessible/u);
      return true;
    });
  }));

for (const [request, call] of [
  [
    "pr edit 986",
    (tracker: ReturnType<typeof createGhTracker>) =>
      tracker.updatePullRequest({ pullRequest: { number: 986 }, body: "b" }),
  ],
  [
    "pr ready 986",
    (tracker: ReturnType<typeof createGhTracker>) =>
      tracker.markReady({ pullRequest: { number: 986 } }),
  ],
  [
    "pr create",
    (tracker: ReturnType<typeof createGhTracker>) =>
      tracker.createDraftPullRequest({
        branch: "h",
        base: "main",
        title: "t",
        body: "b",
      }),
  ],
] as const)
  test(`a 403 on ${request} records the subcommand and GitHub's reason`, () =>
    fixture(async ({ fetch, args, state, root }) => {
      // The wording the installed `gh` prints for a 403 on these subcommands.
      const script = join(root, "gh-403");
      await writeFile(
        script,
        `#!${process.execPath}\nprocess.stderr.write('HTTP 403: Resource not accessible by integration ${TOKEN_SHAPED} (https://api.github.com/graphql)\\n');\nprocess.exitCode = 1;\n`,
        { mode: 0o700 },
      );
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: createGhRunner({ command: script }),
      });
      const tracker = createGhTracker({
        secrets: session.secrets,
        repo: "o/r",
        gh: session.gh,
      });
      const subcommand = request.replace(/ \d+$/u, "");
      await assert.rejects(call(tracker), {
        message: `Unattended GitHub access failed (HTTP status 403; gh ${subcommand}; ${request}; message: Resource not accessible by integration [redacted]); no further GitHub calls permitted`,
      });
    }));

test("a token-shaped value in the refused request is not recorded", () =>
  fixture(async ({ fetch, args, state }) => {
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async () => {
        throw Object.assign(new Error("gh api failed"), {
          exitCode: 1,
          status: 403,
        });
      },
    });
    await assert.rejects(
      session.gh([
        "api",
        `repos/o/r/issues?access_token=${TOKEN_SHAPED}`,
        "-H",
        `Authorization: Bearer ${TOKEN_SHAPED}`,
        "--field",
        `key=${TOKEN_SHAPED}`,
      ]),
      (error: Error) => {
        assert.match(
          error.message,
          /GET repos\/o\/r\/issues\?access_token=\[redacted\]\)/u,
        );
        assert.doesNotMatch(error.message, /ghs_|Authorization|key=/u);
        return true;
      },
    );
  }));

test("a 403 on the review-comment list names its operation", () =>
  fixture(async ({ fetch, args, state }) => {
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async () => {
        throw Object.assign(new Error("gh api failed"), {
          exitCode: 1,
          status: 403,
        });
      },
    });
    const tracker = createGhTracker({
      secrets: session.secrets,
      repo: "o/r",
      gh: session.gh,
    });
    await assert.rejects(
      tracker.postReviewComment({
        pullRequest: { number: 986 },
        marker: "m",
        body: "b",
      }),
      /HTTP status 403; gh issue comment list; GET repos\/o\/r\/issues\/986\/comments/u,
    );
  }));
