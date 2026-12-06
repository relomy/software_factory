// A refused conversation lock does not stop unattended GitHub access (the run goes on), while a rejected credential
// still does.
import assert from "node:assert/strict";
import test from "node:test";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { createGhTracker } from "./gh.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";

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
        new RegExp(`HTTP status ${status}`, "u")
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
      /HTTP status 401/u
    );
    assert.equal(session.gitAccess.signal.aborted, true);
    await assert.rejects(session.gh(["api", "later call"]), /stopped/u);
  }));
