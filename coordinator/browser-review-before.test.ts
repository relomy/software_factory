// The review's diff base served beside the head, for "before" screenshots. Best effort: a base that cannot be set
// up or served costs the "before" images and gives one reason line, never the review's outcome.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { psAvailable, testWithSkipReason } from "./test-capabilities.ts";
import { setTimeout as pause } from "node:timers/promises";
import { hostGit } from "./host-git.ts";
import { withBrowserRunner, type Script } from "./browser-review-fixtures.ts";

const testWithPs = testWithSkipReason(
  psAvailable() ? undefined : "sandbox denies /bin/ps",
);

const UI_CHANGE = () => ({
  exitCode: 0,
  stdout: "src/components/Card.tsx\0",
  stderr: "",
});
const reviewOf = (script: Script, extra = {}) => ({
  setupCommands: ["npm ci"],
  script: { diff: UI_CHANGE, ...script },
  ...extra,
});
const detailsOf = (evidence: Record<string, unknown>[]) =>
  evidence.flatMap((item) => {
    const detail = (
      item.browserValidation as { beforeDetail?: string } | undefined
    )?.beforeDetail;
    return detail ? [detail] : [];
  });
// What the fake sandbox's server start leaves behind: a real process carrying the command's tag, in its own group, as
// the real server and the child it spawns would. `sleep` is its child.
function startedServer(command: string) {
  const tag = /factory-base-[0-9a-f-]{36}/u.exec(command)![0];
  const leader = spawn("/bin/sh", ["-c", `: ${tag}; sleep 300 & wait`], {
    detached: true,
    stdio: "ignore",
  });
  leader.unref();
  return leader.pid!;
}
// Polls until `done`, for the stop that follows an abort.
async function until(done: () => boolean) {
  for (let wait = 0; wait < 200 && !done(); wait++)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Polls the host's process table.
    await pause(25);
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const beforeNotes = (evidence: Record<string, unknown>[]) =>
  evidence.flatMap((item) => {
    const note = (item.browserValidation as { beforeNote?: string } | undefined)
      ?.beforeNote;
    return note ? [note] : [];
  });

test("a served base is named in the guidance, in the base worktree, on its own port", () =>
  withBrowserRunner(reviewOf({}), async (harness) => {
    const result = await harness.review();

    assert.equal(result.result, "reviewed");
    const [sandbox] = harness.agentSandboxes();
    const guidance = sandbox!.runs[0]!.promptArgs.browserValidation!;
    assert.match(
      guidance,
      /diff base is served, fixtures only, bound to loopback, at http:\/\/127\.0\.0\.1:\d+\//u,
    );
    assert.match(guidance, /390 px wide only/u);
    assert.match(guidance, /before--<state>--390\.png/u);
    const start = sandbox!.commands.find((command) =>
      command.includes("FACTORY_BASE_SERVER"),
    )!;
    assert.match(
      start,
      /-- '[^']+' 'VITE_USE_MOCK=true node node_modules\/vite\/bin\/vite\.js --host 127\.0\.0\.1' \d+ \d+ factory-base-[0-9a-f-]{36}$/u,
    );
    assert.deepEqual(beforeNotes(harness.evidence), []);
  }));

test("the guidance sets dark as the colour scheme for every page and names when and how light is captured", () =>
  withBrowserRunner(reviewOf({}), async (harness) => {
    await harness.review();

    const [sandbox] = harness.agentSandboxes();
    const guidance = sandbox!.runs[0]!.promptArgs.browserValidation!;
    assert.match(
      guidance,
      /Open every page in dark: `browser\.newContext\(\{ colorScheme: "dark" \}\)`/u,
    );
    assert.match(guidance, /touches theme code or the issue asks for light/u);
    assert.match(guidance, /`after--<state>-light--390\.png`/u);
    assert.match(guidance, /`before--<state>-light--390\.png`/u);
  }));

testWithPs(
  "the base server and its child are stopped from the host after a review",
  () => {
    let leader = 0;
    return withBrowserRunner(
      reviewOf({
        baseServer: (command) => {
          leader = startedServer(command);
          return {
            exitCode: 0,
            stdout: '{"ready":true,"pid":1}\n',
            stderr: "",
          };
        },
      }),
      async (harness) => {
        const result = await harness.review();

        assert.equal(result.result, "reviewed");
        assert.ok(leader > 0);
        assert.equal(alive(leader), false);
        assert.ok(
          harness.sandboxes.every((sandbox) =>
            sandbox.commands.every((command) => !command.startsWith("kill ")),
          ),
        );
      },
    );
  },
);

testWithPs(
  "a host timer that expires while the server is starting stops what it started",
  () => {
    let leader = 0;
    return withBrowserRunner(
      reviewOf(
        {
          baseServer: (command) => {
            leader = startedServer(command);
            return new Promise(() => {});
          },
        },
        { baseServerDeadlineMs: 50 },
      ),
      async (harness) => {
        const result = await harness.review();

        assert.equal(result.result, "reviewed");
        assert.ok(leader > 0);
        assert.equal(alive(leader), false);
        assert.deepEqual(beforeNotes(harness.evidence), [
          "the base could not be served (its server did not answer in time)",
        ]);
      },
    );
  },
);

testWithPs(
  "an abort while the server is starting stops what it started, and still ends the review",
  () => {
    let leader = 0;
    return withBrowserRunner(
      reviewOf({
        baseServer: (command) => {
          leader = startedServer(command);
          return new Promise(() => {});
        },
      }),
      async (harness) => {
        const abort = new AbortController();
        const review = harness.review({ signal: abort.signal });
        review.catch(() => {});
        await until(() => leader > 0);
        abort.abort(new Error("run aborted"));

        await assert.rejects(review, /run aborted/u);
        await until(() => !alive(leader));
        assert.equal(alive(leader), false);
      },
    );
  },
);

test("a base whose server does not start gives a reason and an unchanged review", () =>
  withBrowserRunner(
    reviewOf({
      baseServer: () => ({
        exitCode: 0,
        stdout:
          '{"ready":false,"reason":"server-exited","detail":"exit code 1 no fixture mode"}\n',
        stderr: "",
      }),
    }),
    async (harness) => {
      const result = await harness.review();

      assert.equal(result.result, "reviewed");
      const [sandbox] = harness.agentSandboxes();
      assert.match(
        sandbox!.runs[0]!.promptArgs.browserValidation!,
        /"Before" screenshots are unavailable.*could not serve the diff base/su,
      );
      assert.deepEqual(beforeNotes(harness.evidence), [
        "the base could not be served (its server exited)",
      ]);
      // The server's own words stay in the run's private evidence, never in the note or the prompt.
      assert.match(detailsOf(harness.evidence)[0]!, /no fixture mode/u);
      assert.doesNotMatch(
        sandbox!.runs[0]!.promptArgs.browserValidation!,
        /no fixture mode/u,
      );
    },
  ));

test("a base server past its deadline gives a reason and an unchanged review", () =>
  withBrowserRunner(
    reviewOf(
      { baseServer: () => new Promise(() => {}) as never },
      { baseServerDeadlineMs: 20 },
    ),
    async (harness) => {
      const result = await harness.review();

      assert.equal(result.result, "reviewed");
      assert.deepEqual(beforeNotes(harness.evidence), [
        "the base could not be served (its server did not answer in time)",
      ]);
    },
  ));

test("a base whose dependencies do not install gives a reason, and the server is never started", () =>
  withBrowserRunner(
    reviewOf({
      baseSetup: () => ({
        exitCode: 1,
        stdout: "",
        stderr: "npm ERR! ci failed",
      }),
    }),
    async (harness) => {
      const result = await harness.review();

      assert.equal(result.result, "reviewed");
      assert.deepEqual(beforeNotes(harness.evidence), [
        "the base could not be served (its dependencies did not install)",
      ]);
      assert.match(detailsOf(harness.evidence)[0]!, /npm ERR! ci failed/u);
      assert.ok(
        harness.sandboxes.every((sandbox) =>
          sandbox.commands.every(
            (command) => !command.includes("FACTORY_BASE_SERVER"),
          ),
        ),
      );
    },
  ));

test("a change outside the UI paths still gets the base, for a reviewer that uses the browser", () =>
  withBrowserRunner(
    { setupCommands: ["npm ci"], script: {} },
    async (harness) => {
      await harness.review();

      assert.ok(
        harness
          .agentSandboxes()[0]!
          .commands.some((command) => command.includes("FACTORY_BASE_SERVER")),
      );
      assert.deepEqual(beforeNotes(harness.evidence), []);
      assert.match(
        harness.agentSandboxes()[0]!.runs[0]!.promptArgs.browserValidation!,
        /diff base is served/u,
      );
    },
  ));

const branches = (source: string) =>
  hostGit(source, "branch", "--format=%(refname:short)").split("\n");

test("a base branch and worktree left by an earlier review are removed before the base is created", () => {
  let source = "";
  let seen: { branches: string[]; leftoverExists: boolean } | undefined;
  let leftover = "";
  return withBrowserRunner(
    reviewOf(
      {},
      {
        createdWorktree: (branch: string) => {
          if (branch.endsWith("-before"))
            seen = {
              branches: branches(source),
              leftoverExists: existsSync(leftover),
            };
          return undefined;
        },
      },
    ),
    async (harness) => {
      source = harness.source;
      leftover = join(harness.root, "leftover-before");
      hostGit(
        source,
        "worktree",
        "add",
        "-b",
        "factory/native-test-before",
        leftover,
        harness.head,
      );

      await harness.review();

      assert.ok(seen, "the base worktree was created");
      assert.ok(!seen.branches.includes("factory/native-test-before"));
      assert.equal(seen.leftoverExists, false);
    },
  );
});

test("a base served at another commit than the one asked for is a reason, and is not served", () => {
  let stale = "";
  return withBrowserRunner(
    reviewOf(
      {},
      {
        createdWorktree: (branch: string) =>
          branch.endsWith("-before") ? stale : undefined,
      },
    ),
    async (harness) => {
      hostGit(harness.source, "commit", "--allow-empty", "-m", "later");
      stale = join(harness.root, "stale-base");
      hostGit(harness.source, "worktree", "add", "--detach", stale, "HEAD");

      const result = await harness.review();

      assert.equal(result.result, "reviewed");
      assert.deepEqual(beforeNotes(harness.evidence), [
        "the base could not be served (its checkout was not at the requested commit)",
      ]);
      assert.ok(
        harness.sandboxes.every((sandbox) =>
          sandbox.commands.every(
            (command) => !command.includes("FACTORY_BASE_SERVER"),
          ),
        ),
      );
    },
  );
});

test("a base whose stop fails leaves the review's outcome, close and lease as a review whose stop succeeds", async () => {
  const ranWith = async (failStop: boolean) => {
    let outcome: Record<string, unknown> = {};
    let head = "";
    await withBrowserRunner(reviewOf({}), async (harness) => {
      head = harness.head;
      const path = process.env.PATH;
      if (failStop) {
        // The host's process listing fails, so the stop of the base's processes cannot be confirmed.
        const directory = join(harness.root, "fake-ps");
        await mkdir(directory);
        await writeFile(join(directory, "ps"), "#!/bin/sh\nexit 1\n");
        await chmod(join(directory, "ps"), 0o755);
        process.env.PATH = `${directory}:${path}`;
      }
      try {
        outcome = (await harness.review()) as Record<string, unknown>;
        // A close that rejects fails the run and keeps its lease.
        await harness.runner.close();
      } finally {
        process.env.PATH = path;
      }
    });
    // Each run's fixture repository commits its own head, so the heads are checked against that run's fixture and not between runs.
    assert.equal(outcome.head, head);
    assert.equal(outcome.reviewedHead, head);
    const { head: _head, reviewedHead: _reviewedHead, ...rest } = outcome;
    return rest;
  };
  const withoutFailure = await ranWith(false);
  assert.deepEqual(await ranWith(true), withoutFailure);
});
