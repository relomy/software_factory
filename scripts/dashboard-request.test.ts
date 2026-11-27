import assert from "node:assert/strict";
import test from "node:test";
import { consumeDashboardRequest } from "./dashboard-request.ts";

const issue = { state: "open", labels: [{ name: "agent:implement" }] };
const labeled = {
  id: 41,
  event: "labeled",
  created_at: "2026-11-27T00:00:00Z",
  actor: { login: "relomy" },
  label: { name: "agent:implement" },
};

function request({
  ticket = issue,
  events = [[labeled]],
  prepareError,
  afterPreparation = events,
  eventId = "41",
}: {
  ticket?: typeof issue;
  events?: (typeof labeled)[][];
  prepareError?: Error;
  afterPreparation?: (typeof labeled)[][];
  eventId?: string;
} = {}) {
  const calls: string[] = [];
  const gh = async ([, endpoint = ""]: string[]) => {
    calls.push(endpoint);
    if (endpoint.endsWith("/events")) return JSON.stringify(events);
    if (endpoint.endsWith("/labels/agent:implement")) return "";
    return JSON.stringify(ticket);
  };
  const prepare = async () => {
    calls.push("prepare");
    if (prepareError) throw prepareError;
    events = afterPreparation;
  };
  return {
    calls,
    run: () => consumeDashboardRequest({ number: "5", eventId, gh, prepare }),
  };
}

test("consumes the owner label only after preparing the Dashboard repository", async () => {
  const { calls, run } = request();
  assert.equal(await run(), true);
  assert.deepEqual(calls, [
    "repos/relomy/dk_dashboard/issues/5",
    "repos/relomy/dk_dashboard/issues/5/events",
    "prepare",
    "repos/relomy/dk_dashboard/issues/5",
    "repos/relomy/dk_dashboard/issues/5/events",
    "repos/relomy/dk_dashboard/issues/5/labels/agent:implement",
  ]);
});

test("resolves the current owner label when the forwarder omits the event ID", async () => {
  assert.equal(await request({ eventId: "" }).run(), true);
  assert.equal(
    await request({
      eventId: "",
      events: [[{ ...labeled, actor: { login: "someone-else" } }]],
    }).run(),
    false
  );
});

test("ignores removed, stale, non-owner, and duplicate label requests", async () => {
  const inputs = [
    { events: [[labeled], [{ ...labeled, id: 42, event: "unlabeled" }]] },
    { events: [[{ ...labeled, id: 42 }], [labeled]] },
    { events: [[{ ...labeled, actor: { login: "someone-else" } }]] },
    { ticket: { ...issue, labels: [] } },
  ];
  await Promise.all(
    inputs.map(async (input) => {
      const { calls, run } = request(input);
      assert.equal(await run(), false);
      assert.ok(
        calls.every((call) => call !== "prepare" && !call.includes("/labels/"))
      );
    })
  );
});

test("does not consume a request when preparing the repository fails", async () => {
  const error = new Error("checkout unavailable");
  const { calls, run } = request({ prepareError: error });
  await assert.rejects(run, error);
  assert.ok(calls.every((call) => !call.includes("/labels/")));
});

test("refuses pull requests and closed issues", async () => {
  const tickets = [
    { ...issue, pull_request: {} },
    { ...issue, state: "closed" },
  ];
  await Promise.all(
    tickets.map(async (ticket) => {
      const { calls, run } = request({ ticket });
      assert.equal(await run(), false);
      assert.deepEqual(calls, ["repos/relomy/dk_dashboard/issues/5"]);
    })
  );
});

test("leaves a replacement label applied during preparation untouched", async () => {
  const { calls, run } = request({
    afterPreparation: [[labeled, { ...labeled, id: 42 }]],
  });
  assert.equal(await run(), false);
  assert.ok(calls.includes("prepare"));
  assert.ok(calls.every((call) => !call.includes("/labels/")));
});
