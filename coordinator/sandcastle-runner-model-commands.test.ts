// Every shell command the model ran reaches the turn's evidence from its native session, at the runner's interface.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { agentPhaseHarness } from "./agent-phase-harness.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";

const executed = (command: string, exitCode: number) =>
  JSON.stringify({
    timestamp: "2026-12-15T10:00:00.000Z",
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: {
        type: "CommandExecution",
        command: ["/bin/zsh", "-lc", command],
        exit_code: exitCode,
      },
    },
  });

test("a Codex turn's evidence lists all of its commands, past 32, with the session path", async () => {
  const harness = await agentPhaseHarness(async () => {
    const day = join(
      harness.runner.codexSessionStorage.hostSessionsDir,
      "2026",
      "12",
      "15",
    );
    await mkdir(day, { recursive: true });
    const path = join(day, "rollout-2026-12-15T10-00-00-sess-1.jsonl");
    await writeFile(
      path,
      Array.from({ length: 40 }, (_, i) =>
        executed(i === 7 ? "npx husky" : `echo ${i}`, i === 7 ? 127 : 0),
      ).join("\n"),
    );
    harness.sandbox.head = "9".repeat(40);
    return {
      stdout: "<factory-result>{}</factory-result>",
      commits: [{ sha: "9".repeat(40) }],
      iterations: [{ sessionId: "sess-1" }],
    };
  });
  try {
    await harness.runner
      .run(
        "implementation",
        phaseContext(harness.head, {
          captureEvidence: async (item: unknown) => {
            harness.evidence.push(item);
            return undefined;
          },
        }),
      )
      .catch(() => undefined);
    const record = (
      harness.evidence as {
        modelCommands?: {
          sessionPath: string;
          commands: { command: string; exitCode: number; error: boolean }[];
        };
      }[]
    ).find((item) => item.modelCommands)?.modelCommands;
    assert.ok(record);
    assert.match(record.sessionPath, /rollout-.*-sess-1\.jsonl$/u);
    assert.equal(record.commands.length, 40);
    assert.deepEqual(record.commands[7], {
      command: "npx husky",
      exitCode: 127,
      error: true,
    });
  } finally {
    await harness.cleanup();
  }
});

test("a turn whose native session cannot be found records its commands as unavailable", async () => {
  const harness = await agentPhaseHarness(async () => {
    harness.sandbox.head = "9".repeat(40);
    return {
      stdout: "<factory-result>{}</factory-result>",
      commits: [{ sha: "9".repeat(40) }],
      iterations: [{ sessionId: "no-such-session" }],
    };
  });
  try {
    await harness.runner
      .run(
        "implementation",
        phaseContext(harness.head, {
          captureEvidence: async (item: unknown) => {
            harness.evidence.push(item);
            return undefined;
          },
        }),
      )
      .catch(() => undefined);
    const record = (harness.evidence as { modelCommands?: unknown }[]).find(
      (item) => item.modelCommands,
    )?.modelCommands;
    assert.deepEqual(record, { commands: [], unavailable: true });
  } finally {
    await harness.cleanup();
  }
});
