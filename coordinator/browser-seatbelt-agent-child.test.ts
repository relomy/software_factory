// The scripted `codex` of the real-Seatbelt browser tests prints its report as the stream line `codex exec --json`
// writes for an agent message, taken from the fixture module. It runs here without Seatbelt, in `mach-only` mode.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scriptedCodex } from "./browser-seatbelt-fixtures.ts";
import { codexAgentMessage } from "./provider-stream-fixtures.ts";

test("the scripted codex reports with the Codex agent-message line from the fixture module", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-scripted-codex-"));
  try {
    const setMode = await scriptedCodex(directory, {
      script: "import json; print(json.dumps({}))",
      probes: [],
    });
    await setMode("mach-only");
    const stdout = execFileSync(join(directory, "codex"), ["exec", "--json"], {
      input: "the review prompt",
      encoding: "utf8",
    });
    const text = `<factory-result>${JSON.stringify({ result: "reviewed", summary: JSON.stringify({ mach: {} }) })}</factory-result>`;
    assert.equal(stdout.trim(), codexAgentMessage(text));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
