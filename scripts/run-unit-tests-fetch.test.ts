import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const denied = {
  message:
    "Unit tests may not reach the network (example.com). Inject a fake fetch.",
};
const reachedDispatcher = new Error("fetch reached the dispatcher");
// Use Node's fetch without opening a socket, even when the preload is absent.
const options = {
  method: "GET",
  dispatcher: {
    dispatch() {
      throw reachedDispatcher;
    },
  },
};

test("the runner blocks non-loopback fetches and permits loopback fetches", async () => {
  await Promise.all([
    assert.rejects(fetch("https://example.com", options), denied),
    assert.rejects(fetch(new URL("https://example.com"), options), denied),
    assert.rejects(fetch(new Request("https://example.com"), options), denied),
    ...["localhost", "127.0.0.1", "[::1]"].map((host) =>
      assert.rejects(fetch(`http://${host}:8080`, options), {
        cause: reachedDispatcher,
      })
    ),
  ]);
});

test("a Node process spawned by a unit test inherits the fetch guard", () => {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `fetch("https://example.com", {
        dispatcher: { dispatch() { throw new Error("fetch reached the dispatcher"); } },
      })`,
    ],
    { encoding: "utf8", timeout: 30_000 }
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(denied.message), result.stderr);
});
