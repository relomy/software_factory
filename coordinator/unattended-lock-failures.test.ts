// A refused conversation lock does not stop unattended GitHub access (the run goes on), while a rejected credential
// still does.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { createGhTracker } from "./gh.ts";
import { issueFetcher } from "./issue-fetcher.ts";
import { REQUEST_EVENT_OPERATION } from "./writer-failure.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

// Skips the pause before the session retries a GitHub 5xx.
const noWait = async () => {};

for (const [status, stops] of [
  [403, false],
  [404, false],
  [410, false],
  [422, false],
  [500, true],
] satisfies [number, boolean][])
  test(`a conversation lock refused with HTTP ${status} ${stops ? "stops" : "leaves open"} unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        wait: noWait,
        gh: async (argv) => {
          if (argv.includes("PUT"))
            throw Object.assign(new Error(`HTTP ${status}`), {
              status,
              exitCode: 1,
            });
          return JSON.stringify({ number: 7, locked: false });
        },
      });
      const tracker = createGhTracker({
        secrets: session.secrets,
        repo: "o/r",
        gh: session.gh,
      });
      await assert.rejects(
        tracker.lockConversation({ number: 7 }),
        new RegExp(`HTTP status ${status}`, "u"),
      );
      assert.equal(session.gitAccess.signal.aborted, stops);
      if (stops)
        await assert.rejects(session.gh(["api", "later call"]), /stopped/u);
      else await session.gh(["api", "repos/o/r/issues/7/comments"]);
    }));

test("a conversation lock rejected for its credential (HTTP 401) still stops unattended access", () =>
  fixture(async ({ fetch, args, state }) => {
    const session = await unattendedWriterAccess(args, {
      stateDirectory: state,
      fetch,
      gh: async (argv) => {
        if (argv.includes("PUT"))
          throw Object.assign(new Error("HTTP 401"), {
            status: 401,
            exitCode: 1,
          });
        return JSON.stringify({ number: 7, locked: false });
      },
    });
    const tracker = createGhTracker({
      secrets: session.secrets,
      repo: "o/r",
      gh: session.gh,
    });
    await assert.rejects(
      tracker.lockConversation({ number: 7 }),
      /HTTP status 401/u,
    );
    assert.equal(session.gitAccess.signal.aborted, true);
    await assert.rejects(session.gh(["api", "later call"]), /stopped/u);
  }));

for (const [status, stops] of [
  [403, false],
  [404, false],
  [410, false],
  [401, true],
  [500, true],
] satisfies [number, boolean][])
  test(`an explore reference read refused with HTTP ${status} ${stops ? "stops" : "leaves open"} unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        wait: noWait,
        gh: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), {
            status,
            exitCode: 1,
          });
        },
      });
      await assert.rejects(
        session.gh(["api", "repos/o/r/issues/500"], {
          operation: "explore reference read",
        }),
        new RegExp(`HTTP status ${status}`, "u"),
      );
      assert.equal(session.gitAccess.signal.aborted, stops);
    }));

for (const operation of [
  "explore issue read",
  "add issue comment",
  "activity label add",
])
  test(`a 403 on ${operation} still stops unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async () => {
          throw Object.assign(new Error("HTTP 403"), {
            status: 403,
            exitCode: 1,
          });
        },
      });
      await assert.rejects(
        session.gh(["api", "repos/o/r/issues/7"], { operation }),
        /HTTP status 403/u,
      );
      assert.equal(session.gitAccess.signal.aborted, true);
    }));

for (const [status, stops] of [
  [404, false],
  [410, false],
  [403, true],
  [500, true],
] satisfies [number, boolean][])
  test(`a review source issue read refused with HTTP ${status} ${stops ? "stops" : "leaves open"} unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        wait: noWait,
        gh: async () => {
          throw Object.assign(new Error(`HTTP ${status}`), {
            status,
            exitCode: 1,
          });
        },
      });
      await assert.rejects(
        session.gh(["api", "repos/o/r/issues/171"], {
          operation: "read source issue",
        }),
        new RegExp(`HTTP status ${status}`, "u"),
      );
      assert.equal(session.gitAccess.signal.aborted, stops);
    }));

// Implement admission reads its issue through the same fetcher under the default label: a missing issue still stops
// unattended access with the session's own message.
for (const status of [404, 410])
  test(`an Implement issue read refused with HTTP ${status} still stops unattended access`, () =>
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
      });
      await assert.rejects(
        issueFetcher(session.gh, { trust: async () => ({}) })("o/r", 7),
        new RegExp(
          `^(?:Error: )?Unattended GitHub access failed \\(HTTP status ${status}; gh read issue`,
          "u",
        ),
      );
      assert.equal(session.gitAccess.signal.aborted, true);
    }));

// The label event only times the run's queue wait, so no failure of its read stops the session, a refusal and the read's
// own time limit included.
for (const [failure, details] of [
  ["HTTP 401", { status: 401, exitCode: 1 }],
  ["HTTP 403", { status: 403, exitCode: 1 }],
  ["HTTP 404", { status: 404, exitCode: 1 }],
  ["HTTP 500", { status: 500, exitCode: 1 }],
  ["the time limit", { code: "ABORT_ERR" }],
] satisfies [string, object][])
  test(`a request event read that fails with ${failure} leaves open unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        wait: noWait,
        gh: async (call: string[]) => {
          if (call.includes("repos/o/r/issues/events/41"))
            throw Object.assign(new Error(failure), details);
          return "{}";
        },
      });
      const signal =
        failure === "the time limit" ? AbortSignal.abort() : undefined;
      await assert.rejects(
        session.gh(["api", "repos/o/r/issues/events/41"], {
          operation: REQUEST_EVENT_OPERATION,
          ...(signal ? { signal } : {}),
        }),
        /GitHub request event read failed, access stays active \(/u,
      );
      assert.equal(session.gitAccess.signal.aborted, false);
      assert.equal(await session.gh(["api", "repos/o/r/issues/7"]), "{}");
    }));

// The rendered issue text only finds images, so a failed read of it costs the images, not the run. A refused credential
// still stops the session: every later call would be refused too.
for (const [failure, details, stops] of [
  ["HTTP 404", { status: 404, exitCode: 1 }, false],
  ["the time limit", { code: "ABORT_ERR" }, false],
  ["HTTP 401", { status: 401, exitCode: 1 }, true],
  ["HTTP 403", { status: 403, exitCode: 1 }, true],
] satisfies [string, object, boolean][])
  test(`an issue image read that fails with ${failure} ${stops ? "stops" : "leaves open"} unattended access`, () =>
    fixture(async ({ fetch, args, state }) => {
      const session = await unattendedWriterAccess(args, {
        stateDirectory: state,
        fetch,
        gh: async (call: string[]) => {
          if (call.includes("repos/o/r/issues/7"))
            throw Object.assign(new Error(failure), details);
          return "{}";
        },
      });
      const signal =
        failure === "the time limit" ? AbortSignal.abort() : undefined;
      await assert.rejects(
        session.gh(["api", "repos/o/r/issues/7"], {
          operation: "read issue images",
          ...(signal ? { signal } : {}),
        }),
      );
      assert.equal(session.gitAccess.signal.aborted, stops);
      const later = session.gh(["api", "repos/o/r/issues/8"], {
        operation: "read issue",
      });
      if (stops) await assert.rejects(later);
      else assert.equal(await later, "{}");
    }));
