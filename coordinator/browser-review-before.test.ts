// The review's diff base served beside the head, for "before" screenshots. Best effort: a base that cannot be set
// up or served costs the "before" images and gives one reason line, never the review's outcome.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { withBrowserRunner, type Script } from "./browser-review-fixtures.ts";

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
      /-- '[^']+' 'VITE_USE_MOCK=true node node_modules\/vite\/bin\/vite\.js --host 127\.0\.0\.1' \d+ \d+$/u,
    );
    assert.ok(
      sandbox!.commands.some((command) => command.startsWith("kill -- -4242")),
    );
    assert.deepEqual(beforeNotes(harness.evidence), []);
  }));

test("a base whose server does not start gives a reason and an unchanged review", () =>
  withBrowserRunner(
    reviewOf({
      baseServer: () => ({
        exitCode: 0,
        stdout:
          '{"ready":false,"reason":"the server exited with code 1","tail":"no fixture mode"}\n',
        stderr: "",
      }),
    }),
    async (harness) => {
      const result = await harness.review();

      assert.equal(result.result, "reviewed");
      const [sandbox] = harness.agentSandboxes();
      assert.match(
        sandbox!.runs[0]!.promptArgs.browserValidation!,
        /No "before" screenshots: the diff base could not be served/u,
      );
      assert.deepEqual(beforeNotes(harness.evidence), [
        "the base could not be served (the server exited with code 1 (no fixture mode))",
      ]);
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
      assert.match(beforeNotes(harness.evidence)[0]!, /did not start within/u);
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
        "the base could not be served (its dependencies did not install: npm ERR! ci failed)",
      ]);
      assert.ok(
        harness.sandboxes.every((sandbox) =>
          sandbox.commands.every(
            (command) => !command.includes("FACTORY_BASE_SERVER"),
          ),
        ),
      );
    },
  ));

test("a change with no UI path takes no base and gives no reason", () =>
  withBrowserRunner(
    { setupCommands: ["npm ci"], script: {} },
    async (harness) => {
      await harness.review();

      assert.ok(
        harness.sandboxes.every((sandbox) =>
          sandbox.commands.every(
            (command) => !command.includes("FACTORY_BASE_SERVER"),
          ),
        ),
      );
      assert.deepEqual(beforeNotes(harness.evidence), []);
      assert.doesNotMatch(
        harness.agentSandboxes()[0]!.runs[0]!.promptArgs.browserValidation!,
        /before--|"before"/u,
      );
    },
  ));
