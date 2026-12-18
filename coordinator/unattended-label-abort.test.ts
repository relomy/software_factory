// A label call its own caller cancelled (the activity sync ran out of its budget) says nothing about the credential or
// GitHub's answer, so it fails safely without stopping the session's GitHub access. Every other failure stays fail-closed.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { UNATTENDED_ACCESS_PREFIX } from "./writer-failure.ts";
import {
  fixture,
  SYNTHETIC_APP_TOKEN,
  unattendedWriterAccess,
  type UnattendedFixture,
} from "./unattended-fixture.ts";

const REPO = "example/fixture";
const ISSUE = 1196;
const LABEL = "agent:in-progress";
const target = { repo: REPO, issue: ISSUE };
const labelsPath = `repos/${REPO}/issues/${ISSUE}/labels`;

const CALLS = {
  read: {
    args: ["api", "--paginate", "--slurp", `${labelsPath}?per_page=100`],
    options: { operation: "activity label read" },
  },
  add: {
    args: ["api", "--method", "POST", labelsPath],
    options: {
      operation: "activity label add",
      activityLabel: LABEL,
      input: JSON.stringify({ labels: [LABEL] }),
    },
  },
  remove: {
    args: ["api", "--method", "DELETE", `${labelsPath}/agent%3Ain-progress`],
    options: { operation: "activity label remove", activityLabel: LABEL },
  },
} as const;

// A `gh` that fails the way a cancelled child does when its signal aborts (with a secret in the raw error), answers
// `failure` for calls tagged so, and succeeds otherwise.
async function open(
  { fetch, args, state }: UnattendedFixture,
  failure?: { status: number },
) {
  return unattendedWriterAccess(args, {
    stateDirectory: state,
    fetch,
    wait: async () => {},
    gh: async (argv, options) => {
      if (options?.signal?.aborted && !failure)
        throw Object.assign(
          new Error(`aborted ${SYNTHETIC_APP_TOKEN} /private/path`),
          {
            exitCode: undefined,
            stderr: SYNTHETIC_APP_TOKEN,
          },
        );
      if (failure && argv.some((part) => part.includes("labels")))
        throw Object.assign(new Error(`gh: HTTP ${failure.status}`), {
          exitCode: 1,
          status: failure.status,
        });
      return "[]";
    },
  });
}

for (const [name, call] of Object.entries(CALLS))
  test(`an aborted activity label ${name} fails safely and a later gh call succeeds`, () =>
    fixture(async (f) => {
      const session = await open(f);
      const controller = new AbortController();
      controller.abort();
      const activityGh = session.activityGh?.(target);
      assert.ok(activityGh);
      await assert.rejects(
        activityGh([...call.args], {
          ...call.options,
          signal: controller.signal,
        }),
        (error: Error) => {
          assert.doesNotMatch(
            error.message,
            /synthetic-writer-canary|private/u,
          );
          assert.equal(error.cause, undefined);
          // `explore-context.ts` ends the run on a message with this prefix.
          assert.equal(
            error.message.startsWith(UNATTENDED_ACCESS_PREFIX),
            false,
          );
          return true;
        },
      );
      assert.equal(session.gitAccess.signal.aborted, false);
      assert.equal(await session.gh(["api", "repos/example/fixture"]), "[]");
    }));

for (const status of [401, 403])
  test(`a label call that fails with ${status} and no abort still stops the session`, () =>
    fixture(async (f) => {
      const session = await open(f, { status });
      const activityGh = session.activityGh?.(target);
      assert.ok(activityGh);
      await assert.rejects(
        activityGh([...CALLS.read.args], { ...CALLS.read.options }),
      );
      assert.equal(session.gitAccess.signal.aborted, true);
      await assert.rejects(
        session.gh(["api", "repos/example/fixture"]),
        /stopped after/u,
      );
    }));

for (const [status, stops] of [
  [401, true],
  [403, true],
  [503, false],
] as const)
  test(`a label call answered ${status} as its signal aborts ${stops ? "still stops" : "does not stop"} the session`, () =>
    fixture(async (f) => {
      const session = await open(f, { status });
      const controller = new AbortController();
      controller.abort();
      const activityGh = session.activityGh?.(target);
      assert.ok(activityGh);
      await assert.rejects(
        activityGh([...CALLS.read.args], {
          ...CALLS.read.options,
          signal: controller.signal,
        }),
      );
      assert.equal(session.gitAccess.signal.aborted, stops);
    }));

test("a non-label call whose signal aborts still stops the session", () =>
  fixture(async (f) => {
    const session = await open(f);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      session.gh(["api", "repos/example/fixture"], {
        signal: controller.signal,
      }),
    );
    assert.equal(session.gitAccess.signal.aborted, true);
    await assert.rejects(
      session.gh(["api", "repos/example/fixture"]),
      /stopped after/u,
    );
  }));

test("after an aborted label read, the end-of-run label removal succeeds", () =>
  fixture(async (f) => {
    const session = await open(f);
    const activityGh = session.activityGh?.(target);
    assert.ok(activityGh);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      activityGh([...CALLS.read.args], {
        ...CALLS.read.options,
        signal: controller.signal,
      }),
    );
    assert.equal(
      await activityGh([...CALLS.remove.args], { ...CALLS.remove.options }),
      "[]",
    );
  }));
