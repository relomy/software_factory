// Decides whether the control build of the real dotnet runner tests reached an outside node or server, and when it did
// not, says what it tried. The pipe messages are MSBuild's comm trace (TryConnectToProcess and TryConnectToPipeStream
// in src/Build/BackEnd/Components/Communications/NodeProviderOutOfProcBase.cs, dotnet/msbuild, SDK 10.0.405 and
// 11.0.101).
import assert from "node:assert/strict";

interface Observation {
  // The sockets the outside build left.
  recorded: string[];
  // Which of its processes' sockets were held open just before the control build, and just after.
  before: string[];
  after: string[];
  // The control build's whole comm trace.
  trace: string;
}

const pipes =
  /(?:Attempting connect to PID \d+ with pipe|Successfully connected to pipe|Failed to connect to pipe) (\S+?)(?= with timeout |\.\.\.!|\. )/gu;

const outcomes = (trace: string, pipe: string) => {
  const failure = `Failed to connect to pipe ${pipe}. `;
  return trace.split("\n").flatMap((line) => {
    if (line.includes(`Successfully connected to pipe ${pipe}...!`))
      return ["connected"];
    const at = line.indexOf(failure);
    return at < 0 ? [] : [`failed: ${line.slice(at + failure.length)}`];
  });
};

const listed = (sockets: string[]) => sockets.join(", ") || "none";

const report = ({ recorded, before, after, trace }: Observation) => {
  const tried = [...trace.matchAll(pipes)].flatMap(([, pipe]) => pipe ?? []);
  const connections = [...new Set([...tried, ...recorded])].map((pipe) => {
    const name = recorded.includes(pipe) ? `${pipe} (recorded)` : pipe;
    const none = tried.includes(pipe)
      ? "no outcome in the trace"
      : "not tried by this build";
    return `  ${name}: ${outcomes(trace, pipe).join("; ") || none}`;
  });
  return [
    "without the shim the build must reach an outside node or server",
    `recorded outside sockets: ${listed(recorded)}`,
    `listening before the control: ${listed(before)}`,
    `listening after the control: ${listed(after)}`,
    "connections:",
    ...connections,
    "A node can also stop listening during the control: it exits when its connected build is killed, or when it answers a build that had stopped waiting.",
    "trace:",
    trace,
  ].join("\n");
};

export const assertOutsideReached = (observation: Observation) => {
  const { recorded, before, trace } = observation;
  const reached = recorded.some(
    (socket) =>
      before.includes(socket) &&
      trace.includes(`Successfully connected to pipe ${socket}...!`),
  );
  // Built only on a failure: the trace is long.
  if (!reached) assert.fail(report(observation));
};
