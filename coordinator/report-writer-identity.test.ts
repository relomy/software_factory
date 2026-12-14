// The ended-run report's writer identity line: each saved mode the factory has written keeps its wording, and a mode
// the code does not know reads as unrecognised, never as the gh fallback. Fake runner, temporary state directory.
import assert from "node:assert/strict";
import test from "node:test";
import { runTask } from "./engine.ts";
import type { WriterIdentity } from "./writer-session.ts";
import {
  coordinatorIdentity,
  runner,
  task,
  withState,
  type ReportRun,
} from "./report-fixtures.ts";

const SAVED: [string, unknown, string][] = [
  [
    "github-app",
    { mode: "github-app", login: "factory[bot]" },
    "Writer identity: GitHub App installation token (bot login: factory[bot])",
  ],
  [
    "explicit-credential with a login",
    { mode: "explicit-credential", login: "ci" },
    "Writer identity: explicit scoped credential (gh login: ci)",
  ],
  [
    "explicit-credential without a login",
    { mode: "explicit-credential", login: null },
    "Writer identity: explicit scoped credential (gh login not resolved)",
  ],
  [
    "gh-fallback with a login",
    { mode: "gh-fallback", login: "operator" },
    "Writer identity: gh fallback (current gh login: operator)",
  ],
  [
    "gh-fallback without a login",
    { mode: "gh-fallback", login: null },
    "Writer identity: gh fallback (gh login not resolved)",
  ],
  [
    "none",
    { mode: "none", login: null },
    "Writer identity: none (--no-writers; no GitHub writes were made)",
  ],
  [
    "github-app with no login",
    { mode: "github-app" },
    "Writer identity: GitHub App installation token (bot login: unknown login)",
  ],
  [
    "github-app with a non-string login",
    { mode: "github-app", login: 7 },
    "Writer identity: GitHub App installation token (bot login: unknown login)",
  ],
  [
    "explicit-credential with a non-string login",
    { mode: "explicit-credential", login: { name: "ci" } },
    "Writer identity: explicit scoped credential (gh login not resolved)",
  ],
  [
    "gh-fallback with a non-string login",
    { mode: "gh-fallback", login: 7 },
    "Writer identity: gh fallback (gh login not resolved)",
  ],
  [
    "an unknown mode string",
    { mode: "token-file", login: "operator" },
    "Writer identity: unrecognised writer identity",
  ],
  [
    "a non-string mode",
    { mode: 7, login: "operator" },
    "Writer identity: unrecognised writer identity",
  ],
  [
    "a missing mode",
    { login: "operator" },
    "Writer identity: unrecognised writer identity",
  ],
];

for (const [name, writerIdentity, line] of SAVED)
  test(`the ended-run report shows ${name} as its own writer identity line`, () =>
    withState(async (dir) => {
      const state: ReportRun = await runTask(
        task,
        runner({
          implementation: () => ({
            result: "question",
            questions: ["Which?"],
            blocker: "Undecided.",
          }),
        }),
        dir,
        {
          coordinatorIdentity,
          report: { local: true },
          // A saved identity is any JSON value; the report reads it through the saved parser.
          writerIdentity: writerIdentity as WriterIdentity,
        },
      );
      assert.ok(state.report!.body.split("\n").includes(`- ${line}`));
    }));
