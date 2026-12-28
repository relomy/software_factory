// What a review session is launched with (ADR 0019). The provider's prompt cache is read again only while the model,
// the flags and the tool list stay the same, so every turn of one session keeps the first turn's launch, and no turn
// passes a result schema: a schema adds a tool to the list. Fake model turns; no real model.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PROVIDERS } from "./agent-phase-harness.ts";
import { block } from "./sandcastle-runner-turn-fixtures.ts";
import {
  finding,
  FIXED,
  fixed,
  list,
  settled,
  suspicion,
  withHarness,
} from "./sandcastle-runner-pr-review-harness.ts";

const SCHEMA_FLAG = /--json-schema|--output-schema/u;
const withoutResume = (command: string) =>
  command.replace(/ (?:--resume|exec resume) '[^']*'/u, "");

const fixing = (moveHead: (to?: string) => void) => {
  moveHead();
  return fixed({ number: 1, status: "fixed", commit: FIXED });
};
// A fix reply whose pull request text breaks the text rules gets one correction, the Implement review's last turn.
const describedFix = (prSummary: string) =>
  block(
    JSON.stringify({
      result: "fixed",
      outcomes: [{ number: 1, status: "fixed", commit: FIXED }],
      prSummary,
      prEvidence: "x",
      prMergeDanger: "y",
    }),
  );
const sessions = [
  {
    review: "a pull request review",
    implement: false,
    // The screenshot turn, an unusable list, its correction, the settle turn and the fix turn.
    replies: [
      "Screenshots taken.",
      list("not a finding"),
      list(finding(), suspicion()),
      settled({ number: 1, status: "ruled-out", reason: "Guarded." }),
      fixing,
    ],
  },
  {
    review: "an Implement review",
    implement: true,
    // The check, the screenshot turn, an unusable list, its correction, the fix turn and its description's correction.
    replies: [
      "Checked.",
      "Screenshots taken.",
      list("not a finding"),
      list(finding()),
      (moveHead: (to?: string) => void) => {
        moveHead();
        return describedFix("no sketch");
      },
      describedFix("Fixes it.\n\n```text\nretry -> stop\n```"),
    ],
  },
];

for (const provider of PROVIDERS)
  for (const { review, implement, replies } of sessions)
    test(`${provider}: every turn of ${review} keeps the first turn's launch, with no result schema`, () =>
      withHarness({ provider, implement, replies }, async (harness) => {
        await harness.run(undefined, {
          extraCorrection: async () => ({ prompt: "Take the screenshots." }),
        });
        assert.equal(harness.prompts.length, replies.length);
        // A launch of its own, with another schema or tool list, would differ here.
        assert.equal(new Set(harness.launches.map(withoutResume)).size, 1);
        for (const command of harness.launches)
          assert.doesNotMatch(command, SCHEMA_FLAG);
        assert.deepEqual(harness.viaResume, harness.prompts);
        for (const prompt of harness.prompts)
          assert.doesNotMatch(prompt, /`report` member|\{"report":/u);
      }));

// The first turn is where the review finds its bugs: its prompt and its launch change only on purpose (#1451).
test("the first turn of a pull request review is launched with this prompt and these flags", () =>
  withHarness({ replies: [list()] }, async (harness) => {
    await harness.run();
    const template = await readFile(
      new URL("prompts/pr-review.md", import.meta.url),
    );
    // The settings also carry the Bash hook, whose path is the task's temporary directory (claude-bash-hook.test.ts).
    const [agent] = harness.agents;
    assert.ok(agent);
    assert.match(
      agent,
      /^claude --print --verbose --permission-mode bypassPermissions --output-format stream-json --model 'claude-sonnet-5-5' --effort high '--settings' '\{"attribution":\{"commit":"","pr":""\},"showThinkingSummaries":true,"hooks":\{"PreToolUse":\[\{"matcher":"Bash","hooks":\[\{"type":"command","command":"[^"]*claude-shell\/claude-bash-hook\.ts[^"]*"\}\]\}\]\}\}' '--disable-slash-commands' '--tools' 'Bash,Read,Edit,Write'$/u,
    );
    assert.equal(
      createHash("sha256").update(template).digest("hex"),
      "7f382e4ca05ff3a58d9ae90d3e20555dc4db0c1cfd8a92fe3173ec4c77254e3b",
    );
  }));

test("codex: the first turn of a pull request review is launched with these flags", () =>
  withHarness({ provider: "codex", replies: [list()] }, async (harness) => {
    await harness.run();
    assert.equal(
      harness.agents[0],
      "codex exec --json --dangerously-bypass-approvals-and-sandbox -m 'gpt-6-luna'",
    );
  }));
