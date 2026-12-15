// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { createGhRunner, createGhTracker } from "./gh.ts";

// The options a gh runner takes, as `createGhRunner`'s runner declares them.
type GhRunOptions = NonNullable<
  Parameters<ReturnType<typeof createGhRunner>>[1]
>;

/** A recorded call: its arguments and the options the tracker passed. */
interface FakeGhCall extends GhRunOptions {
  args: string[];
}

/** A reply: stdout as a string, a value sent as JSON, an error to throw, or a function of the call that gives one. */
type FakeGhReply =
  | string
  | Error
  | readonly unknown[]
  | Record<string, unknown>
  | ((args: string[], options: GhRunOptions) => unknown);

// Fake gh: a command runner `(args, { env, input, signal }) -> stdout`. No real gh, no network.
function fakeGh(handlers: Record<string, FakeGhReply> = {}) {
  const calls: FakeGhCall[] = [];
  const gh = async (args: string[], options: GhRunOptions = {}) => {
    calls.push({ args, ...options });
    const key = args.join(" ");
    for (const [pattern, reply] of Object.entries(handlers)) {
      if (key.includes(pattern)) {
        const value =
          typeof reply === "function" ? reply(args, options) : reply;
        if (value instanceof Error) throw value;
        return typeof value === "string" ? value : JSON.stringify(value);
      }
    }
    throw new Error(`unexpected gh call: ${key}`);
  };
  gh.calls = calls;
  return gh;
}

const LABEL = "agent:in-progress";
const encoded = "agent%3Ain-progress";

test("reading labels follows every page and returns the complete name set", async () => {
  const controller = new AbortController();
  const gh = fakeGh({
    "issues/7/labels": [[{ name: "bug" }, { name: LABEL }], [{ name: "x" }]],
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  const labels = await tracker.readIssueLabels({
    repo: "o/r",
    issue: 7,
    signal: controller.signal,
  });
  assert.deepEqual(labels, ["bug", LABEL, "x"]);
  assert.deepEqual(gh.calls[0]!.args, [
    "api",
    "repos/o/r/issues/7/labels?per_page=100",
    "--paginate",
    "--slurp",
  ]);
  assert.equal(gh.calls[0]!.signal, controller.signal);
});

test("an observation that is not a complete label list is an error, never an empty set", async () => {
  for (const reply of [{ message: "nope" }, [[{ nameless: true }]], "null"]) {
    const tracker = createGhTracker({
      secrets: () => [],
      repo: "o/r",
      gh: fakeGh({ "issues/7/labels": reply }),
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(
      tracker.readIssueLabels({ repo: "o/r", issue: 7 }),
      /label/,
    );
  }
});

test("adding names one label that must already exist, appends it, and never replaces the set", async () => {
  const controller = new AbortController();
  const gh = fakeGh({
    [`repos/o/r/labels/${encoded}`]: { name: LABEL },
    "issues/7/labels --input -": [{ name: LABEL }],
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  await tracker.addIssueLabel({
    repo: "o/r",
    issue: 7,
    label: LABEL,
    signal: controller.signal,
  });
  assert.deepEqual(gh.calls[0]!.args, ["api", `repos/o/r/labels/${encoded}`]);
  assert.deepEqual(gh.calls[1]!.args, [
    "api",
    "--method",
    "POST",
    "repos/o/r/issues/7/labels",
    "--input",
    "-",
  ]);
  assert.deepEqual(JSON.parse(gh.calls[1]!.input!), { labels: [LABEL] });
  assert.equal(gh.calls[1]!.signal, controller.signal);
  assert.equal(
    gh.calls.some((call) => call.args.includes("PUT")),
    false,
  );
});

test("a missing repository label is reported and never created", async () => {
  const gh = fakeGh({
    [`repos/o/r/labels/${encoded}`]: Object.assign(
      new Error("gh api failed (exit 1): HTTP 404"),
      { status: 404, exitCode: 1 },
    ),
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  await assert.rejects(
    tracker.addIssueLabel({ repo: "o/r", issue: 7, label: LABEL }),
    /could not be found or accessed.*not created.*If missing.*gh label create/s,
  );
  assert.equal(gh.calls.length, 1);
});

test("a label lookup failure drops raw transport fields and nested causes", async () => {
  const canary = "synthetic-label-transport-canary";
  const transportError = Object.assign(new Error("lookup failed"), {
    stderr: canary,
    stdout: canary,
    spawnargs: [canary],
    cause: new Error(canary),
  });
  const gh = fakeGh({ [`repos/o/r/labels/${encoded}`]: transportError });
  const tracker = createGhTracker({ repo: "o/r", gh, secrets: () => [canary] });
  await assert.rejects(
    tracker.addIssueLabel({ repo: "o/r", issue: 7, label: LABEL }),
    (error: Error) => {
      assert.match(error.message, /cannot be read.*lookup failed/s);
      assert.doesNotMatch(error.message, /gh label create/);
      assert.equal(error.cause, undefined);
      assert.equal(inspect(error, { depth: null }).includes(canary), false);
      return true;
    },
  );
  assert.equal(gh.calls.length, 1);
});

for (const status of [403, 500])
  test(`a label existence HTTP ${status} failure has no create hint`, async () => {
    const gh = fakeGh({
      [`repos/o/r/labels/${encoded}`]: Object.assign(
        new Error(`gh api failed (exit 1): HTTP ${status}`),
        { status, exitCode: 1 },
      ),
    });
    const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
    await assert.rejects(
      tracker.addIssueLabel({ repo: "o/r", issue: 7, label: LABEL }),
      (error: Error) => {
        assert.match(error.message, /cannot be read/);
        assert.match(error.message, new RegExp(`HTTP ${status}`));
        assert.doesNotMatch(error.message, /gh label create/);
        return true;
      },
    );
    assert.equal(gh.calls.length, 1);
  });

test("a remove 404 says the label may be absent from the issue", async () => {
  const gh = fakeGh({
    [`issues/7/labels/${encoded}`]: Object.assign(
      new Error("gh api failed (exit 1): HTTP 404"),
      { status: 404, exitCode: 1 },
    ),
  });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  await assert.rejects(
    tracker.removeIssueLabel({ repo: "o/r", issue: 7, label: LABEL }),
    (error: Error) => {
      assert.match(
        error.message,
        /could not be removed.*may not be on the issue or may not exist/,
      );
      assert.doesNotMatch(error.message, /gh label create/);
      return true;
    },
  );
});

test("removing deletes only the named label with its name encoded", async () => {
  const gh = fakeGh({ [`issues/7/labels/${encoded}`]: [{ name: "bug" }] });
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  await tracker.removeIssueLabel({ repo: "o/r", issue: 7, label: LABEL });
  assert.deepEqual(gh.calls[0]!.args, [
    "api",
    "--method",
    "DELETE",
    `repos/o/r/issues/7/labels/${encoded}`,
  ]);
  assert.equal(gh.calls.length, 1);
});

test("a request for another repository is refused before any GitHub call", async () => {
  const gh = fakeGh();
  const tracker = createGhTracker({ secrets: () => [], repo: "o/r", gh });
  await assert.rejects(
    tracker.readIssueLabels({ repo: "o/other", issue: 7 }),
    /not o\/other/,
  );
  assert.deepEqual(gh.calls, []);
});

test("a label failure never carries the credential in its message", async () => {
  const gh = fakeGh({
    "issues/7/labels": new Error("request failed for token secret-token-123"),
  });
  const tracker = createGhTracker({
    repo: "o/r",
    gh,
    secrets: () => ["secret-token-123"],
  });
  await assert.rejects(
    tracker.readIssueLabels({ repo: "o/r", issue: 7 }),
    (error: Error) => !error.message.includes("secret-token-123"),
  );
});

test("a tracker bound to a mixed-case repository slug serves the lower-cased association, and still refuses another repository", async () => {
  const gh = fakeGh({ "issues/7/labels": [[{ name: "bug" }]] });
  const tracker = createGhTracker({
    secrets: () => [],
    repo: "Relomy/Repo",
    gh,
  });
  assert.deepEqual(
    await tracker.readIssueLabels({ repo: "relomy/repo", issue: 7 }),
    ["bug"],
  );
  assert.equal(
    gh.calls[0]!.args[1],
    "repos/Relomy/Repo/issues/7/labels?per_page=100",
  );
  await assert.rejects(
    tracker.readIssueLabels({ repo: "relomy/other", issue: 7 }),
    /writes to Relomy\/Repo, not relomy\/other/,
  );
});
