import assert from "node:assert/strict";
import test from "node:test";
import { withoutClaudeCodeTmpdir } from "./test-claude-env.ts";

// A stand-in case that records the hooks node would run when the case ends, pass or fail.
function fakeCase() {
  const hooks: (() => void)[] = [];
  return {
    after: (hook: () => void) => void hooks.push(hook),
    end: () => hooks.forEach((hook) => hook()),
  };
}

function restoreAfter(t: test.TestContext) {
  const previous = process.env.CLAUDE_CODE_TMPDIR;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
    else process.env.CLAUDE_CODE_TMPDIR = previous;
  });
}

test("the case runs without CLAUDE_CODE_TMPDIR and the value returns when it ends", (t) => {
  restoreAfter(t);
  process.env.CLAUDE_CODE_TMPDIR = "/inherited";
  const testCase = fakeCase();
  withoutClaudeCodeTmpdir(testCase);
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, undefined);
  testCase.end();
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, "/inherited");
});

test("an unset variable stays unset, and a case's own value does not leak", (t) => {
  restoreAfter(t);
  delete process.env.CLAUDE_CODE_TMPDIR;
  const testCase = fakeCase();
  withoutClaudeCodeTmpdir(testCase);
  process.env.CLAUDE_CODE_TMPDIR = "/case-own";
  testCase.end();
  assert.equal(process.env.CLAUDE_CODE_TMPDIR, undefined);
});
