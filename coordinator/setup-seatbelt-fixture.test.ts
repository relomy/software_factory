// The Seatbelt setup fixture runs as Claude by default, which refuses an ambient `CLAUDE_CODE_TMPDIR` (a Claude Code
// session sets it for its children), so the fixture removes it while a runner is open and puts it back after.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { withRunner } from "./setup-seatbelt-fixture.ts";

test("a Claude runner opens without the host's CLAUDE_CODE_TMPDIR, which comes back after", async (t) => {
  const previous = process.env.CLAUDE_CODE_TMPDIR;
  process.env.CLAUDE_CODE_TMPDIR = "/host/claude-tmp";
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = previous;
  });
  let inside: string | undefined = "unset";
  await withRunner([], async () => {
    inside = process.env.CLAUDE_CODE_TMPDIR;
  });
  assert.equal(inside, undefined);
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, "/host/claude-tmp");
});
