import type { TestContext } from "node:test";

// Sandcastle's Seatbelt sandbox sets `CLAUDE_CODE_TMPDIR` in every sandbox it opens, so a unit test run inside a factory
// sandbox inherits it. The host-ambient check refuses it for a Claude run, which would fail every Claude-phase case before
// it reached the behaviour it asserts. Call this first in such a case: it removes the variable and restores it when the
// case ends, whether the case passes or fails. The check itself stays unchanged and keeps its own test.
export function withoutClaudeCodeTmpdir(t: Pick<TestContext, "after">) {
  const previous = process.env.CLAUDE_CODE_TMPDIR;
  delete process.env.CLAUDE_CODE_TMPDIR;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = previous;
  });
}
