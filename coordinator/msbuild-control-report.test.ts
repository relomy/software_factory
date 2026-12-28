// The trace lines are MSBuild 10.0.405's own, saved from a control build whose outside node was paused (#1516).
import assert from "node:assert/strict";
import test from "node:test";
import { assertOutsideReached } from "./msbuild-control-report.ts";

const node = "/tmp/MSBuild43859";
const other = "/tmp/MSBuild42310";
const line = (text: string) =>
  `.NET TP Worker (TID 9) 639340674575116180 +      0.03ms: ${text}\n`;
const attempt = (pid: number) =>
  line(
    `Attempting connect to PID ${pid} with pipe /tmp/MSBuild${pid} with timeout 0 ms`,
  );
const connected = line(`Successfully connected to pipe ${node}...!`);
const lateReply = line(
  `Failed to connect to pipe ${node}. Did not receive return handshake in 50ms`,
);
const gone = line(
  `Failed to connect to pipe ${other}. The operation has timed out.`,
);

const failureOf = (observation: Parameters<typeof assertOutsideReached>[0]) => {
  try {
    assertOutsideReached(observation);
  } catch (error) {
    assert.ok(error instanceof Error);
    return error.message;
  }
  return assert.fail("the control must fail");
};

test("a build that connected to a recorded socket listening before it passes", () => {
  assertOutsideReached({
    recorded: [node],
    before: [node],
    after: [],
    trace: attempt(43_859) + connected,
  });
});

test("a failed control reports the recorded sockets, what listened around it and each connection's outcome", () => {
  const trace = attempt(42_310) + gone + attempt(43_859) + lateReply;
  const message = failureOf({
    recorded: [node],
    before: [node],
    after: [node],
    trace,
  });
  assert.equal(
    message,
    `without the shim the build must reach an outside node or server
recorded outside sockets: ${node}
listening before the control: ${node}
listening after the control: ${node}
connections:
  ${other}: failed: The operation has timed out.
  ${node} (recorded): failed: Did not receive return handshake in 50ms
A node can also stop listening during the control: it exits when its connected build is killed, or when it answers a build that had stopped waiting.
trace:
${trace}`,
  );
});

test("a recorded socket the build never tried, and a try with no end, are named as such", () => {
  const message = failureOf({
    recorded: [node],
    before: [],
    after: [],
    trace: attempt(42_310),
  });
  assert.match(message, /listening before the control: none\n/u);
  assert.match(message, /\/tmp\/MSBuild42310: no outcome in the trace\n/u);
  assert.match(
    message,
    /\/tmp\/MSBuild43859 \(recorded\): not tried by this build\n/u,
  );
});

test("a connection to a socket that was not recorded, or not listening before the build, does not pass", () => {
  for (const observation of [
    { recorded: [other], before: [other], after: [], trace: connected },
    { recorded: [node], before: [], after: [], trace: connected },
  ]) {
    assert.match(failureOf(observation), /\/tmp\/MSBuild43859.*: connected\n/u);
  }
});
