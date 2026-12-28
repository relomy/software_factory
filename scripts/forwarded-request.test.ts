import assert from "node:assert/strict";
import test from "node:test";
import { consumeForwardedRequest } from "./forwarded-request.ts";

const issue = { state: "open", labels: [{ name: "agent:implement" }] };
const labeled = {
  id: 41,
  event: "labeled",
  created_at: "2026-11-27T00:00:00Z",
  actor: { login: "relomy" },
  label: { name: "agent:implement" },
};
const sameRepository = { repo: { full_name: "relomy/dk_dashboard" } };
const pull = { head: sameRepository, base: sameRepository };

function request({
  repository = "relomy/dk_dashboard",
  operation = "implement",
  ticket = issue,
  events = [[labeled]],
  pullRequest = pull,
  prepareError,
  afterPreparation = events,
  pullAfterPreparation = pullRequest,
  eventId = "41",
}: {
  repository?: string;
  operation?: string;
  ticket?: typeof issue & { pull_request?: object };
  events?: (typeof labeled)[][];
  pullRequest?: { head: { repo: object | null }; base: { repo: object } };
  prepareError?: Error;
  afterPreparation?: (typeof labeled)[][];
  pullAfterPreparation?: {
    head: { repo: object | null };
    base: { repo: object };
  };
  eventId?: string;
} = {}) {
  const calls: string[] = [];
  const gh = async ([, endpoint = ""]: string[]) => {
    calls.push(endpoint);
    if (endpoint.endsWith("/events")) return JSON.stringify(events);
    if (endpoint.includes("/labels/")) return "";
    if (endpoint.includes("/pulls/")) return JSON.stringify(pullRequest);
    return JSON.stringify(ticket);
  };
  const prepare = async () => {
    calls.push("prepare");
    if (prepareError) throw prepareError;
    events = afterPreparation;
    pullRequest = pullAfterPreparation;
  };
  return {
    calls,
    run: () =>
      consumeForwardedRequest({
        repository,
        operation,
        number: "5",
        eventId,
        gh,
        prepare,
      }),
  };
}

test("consumes the owner label only after preparing the Dashboard repository", async () => {
  const { calls, run } = request();
  assert.equal(await run(), "41");
  assert.deepEqual(calls, [
    "repos/relomy/dk_dashboard/issues/5",
    "repos/relomy/dk_dashboard/issues/5/events",
    "prepare",
    "repos/relomy/dk_dashboard/issues/5",
    "repos/relomy/dk_dashboard/issues/5/events",
    "repos/relomy/dk_dashboard/issues/5/labels/agent:implement",
  ]);
});

test("consumes the existing owner Explore label on DK Results without an event ID", async () => {
  const label = { name: "agent:explore" };
  const { calls, run } = request({
    repository: "relomy/dk_results",
    operation: "explore",
    eventId: "",
    ticket: { ...issue, labels: [label, ...issue.labels] },
    events: [
      [
        { ...labeled, label },
        { ...labeled, id: 42 },
      ],
    ],
  });
  assert.equal(await run(), "41");
  assert.deepEqual(calls, [
    "repos/relomy/dk_results/issues/5",
    "repos/relomy/dk_results/issues/5/events",
    "prepare",
    "repos/relomy/dk_results/issues/5",
    "repos/relomy/dk_results/issues/5/events",
    "repos/relomy/dk_results/issues/5/labels/agent:explore",
  ]);
});

// Any well-formed repository may ask: whether it is served is the App mint's and `.factory.json`'s decision.
test("consumes a request from a repository no list names", async () => {
  const { calls, run } = request({ repository: "elsewhere/project" });
  assert.equal(await run(), "41");
  assert.equal(
    calls.at(-1),
    "repos/elsewhere/project/issues/5/labels/agent:implement",
  );
});

test("rejects unknown operations and malformed repositories before GitHub access", async () => {
  const requests = [
    ["relomy/dk_dashboard", "abandon"],
    ["relomy/dk_results", ""],
    ["relomy/dk_results", "constructor"],
    ["", "explore"],
    ["relomy", "explore"],
    ["relomy/dk_results/issues", "explore"],
    ["relomy/..", "review"],
    ["../relomy", "review"],
  ] as const;
  await Promise.all(
    requests.map(async ([repository, operation]) => {
      const { calls, run } = request({ repository, operation });
      await assert.rejects(run, /Unsupported forwarded factory request/u);
      assert.deepEqual(calls, []);
    }),
  );
});

test("resolves the current owner label when the forwarder omits the event ID", async () => {
  assert.equal(await request({ eventId: "" }).run(), "41");
  assert.equal(
    await request({
      eventId: "",
      events: [[{ ...labeled, actor: { login: "someone-else" } }]],
    }).run(),
    undefined,
  );
});

test("returns the ID of the label event it consumed, matching the forwarder's ID", async () => {
  const { calls, run } = request({ eventId: "41" });
  assert.equal(await run(), "41");
  assert.equal(
    calls.at(-1),
    "repos/relomy/dk_dashboard/issues/5/labels/agent:implement",
  );
});

test("refuses a forwarded event ID that is not the current request's, and consumes nothing", async () => {
  const { calls, run } = request({ eventId: "42" });
  assert.equal(await run(), undefined);
  assert.ok(
    calls.every((call) => call !== "prepare" && !call.includes("/labels/")),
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
      assert.equal(await run(), undefined);
      assert.ok(
        calls.every((call) => call !== "prepare" && !call.includes("/labels/")),
      );
    }),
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
      assert.equal(await run(), undefined);
      assert.deepEqual(calls, ["repos/relomy/dk_dashboard/issues/5"]);
    }),
  );
});

test("leaves a replacement label applied during preparation untouched", async () => {
  const { calls, run } = request({
    afterPreparation: [[labeled, { ...labeled, id: 42 }]],
  });
  assert.equal(await run(), undefined);
  assert.ok(calls.includes("prepare"));
  assert.ok(calls.every((call) => !call.includes("/labels/")));
});

function labeledRequest(
  operation: "explore" | "review" | "update-branch",
  isPull: boolean,
) {
  const label = { name: `agent:${operation}` };
  return {
    operation,
    ticket: {
      state: "open",
      labels: [label],
      ...(isPull ? { pull_request: {} } : {}),
    },
    events: [[{ ...labeled, label }]],
  };
}

async function assertUnconsumed(input: Parameters<typeof request>[0]) {
  const { calls, run } = request(input);
  assert.equal(await run(), undefined);
  assert.ok(
    calls.every((call) => call !== "prepare" && !call.includes("/labels/")),
  );
}

test("consumes the owner Review label on a same-repository Dashboard pull request", async () => {
  const { calls, run } = request(labeledRequest("review", true));
  assert.equal(await run(), "41");
  const checks = [
    "repos/relomy/dk_dashboard/issues/5",
    "repos/relomy/dk_dashboard/pulls/5",
    "repos/relomy/dk_dashboard/issues/5/events",
  ];
  assert.deepEqual(calls, [
    ...checks,
    "prepare",
    ...checks,
    "repos/relomy/dk_dashboard/issues/5/labels/agent:review",
  ]);
});

test("consumes the owner update-branch label on a same-repository Dashboard pull request", async () => {
  const { calls, run } = request(labeledRequest("update-branch", true));
  assert.equal(await run(), "41");
  assert.equal(
    calls.at(-1),
    "repos/relomy/dk_dashboard/issues/5/labels/agent:update-branch",
  );
  assert.ok(calls.includes("repos/relomy/dk_dashboard/pulls/5"));
});

test("refuses update-branch on an issue, on a closed pull request, on a fork head, and from anyone but the owner", async () => {
  await assertUnconsumed(labeledRequest("update-branch", false));
  const input = labeledRequest("update-branch", true);
  await assertUnconsumed({
    ...input,
    ticket: { ...input.ticket, state: "closed" },
  });
  const fork = { repo: { full_name: "someone-else/dk_dashboard" } };
  await assertUnconsumed({ ...input, pullRequest: { ...pull, head: fork } });
  await assertUnconsumed({ ...input, pullRequest: { ...pull, base: fork } });
  await assertUnconsumed({
    ...input,
    events: input.events.map((page) =>
      page.map((event) => ({ ...event, actor: { login: "someone-else" } })),
    ),
  });
});

test("consumes the owner Explore label on a Dashboard issue", async () => {
  const { calls, run } = request(labeledRequest("explore", false));
  assert.equal(await run(), "41");
  assert.equal(
    calls.at(-1),
    "repos/relomy/dk_dashboard/issues/5/labels/agent:explore",
  );
});

test("refuses Review on an issue and Explore on a pull request", async () => {
  await assertUnconsumed(labeledRequest("review", false));
  await assertUnconsumed(labeledRequest("explore", true));
});

test("refuses Review of a closed pull request", async () => {
  const input = labeledRequest("review", true);
  await assertUnconsumed({
    ...input,
    ticket: { ...input.ticket, state: "closed" },
  });
});

test("refuses Review unless head and base are in the target repository", async () => {
  const fork = { repo: { full_name: "someone-else/dk_dashboard" } };
  const pulls = [
    { ...pull, head: fork },
    { ...pull, head: { repo: null } },
    { ...pull, base: fork },
  ];
  await Promise.all(
    pulls.map((pullRequest) =>
      assertUnconsumed({ ...labeledRequest("review", true), pullRequest }),
    ),
  );
});

test("leaves the Review label when the head repository changes during preparation", async () => {
  const { calls, run } = request({
    ...labeledRequest("review", true),
    pullAfterPreparation: { ...pull, head: { repo: null } },
  });
  assert.equal(await run(), undefined);
  assert.ok(calls.includes("prepare"));
  assert.ok(calls.every((call) => !call.includes("/labels/")));
});

test("refuses Review and Explore labels added by anyone but the owner", async () => {
  await Promise.all(
    (["review", "explore"] as const).map((operation) => {
      const input = labeledRequest(operation, operation === "review");
      return assertUnconsumed({
        ...input,
        events: input.events.map((page) =>
          page.map((event) => ({ ...event, actor: { login: "someone-else" } })),
        ),
      });
    }),
  );
});
