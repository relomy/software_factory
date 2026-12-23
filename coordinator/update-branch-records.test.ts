import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertCanonicalAdmission } from "./activity.ts";
import { UPDATE_BRANCH_OUTCOMES } from "./run-record.ts";
import { runStatusCommand } from "./status.ts";
import { runUpdateBranch } from "./update-branch.ts";
import { scenario, seedWith } from "./update-branch-fixture.ts";

type Context = ReturnType<typeof scenario>;

// Each outcome is produced by the real command code (`runUpdateBranch`), which saves the record in `context.state`.
const OUTCOMES: Record<string, (context: Context) => Promise<unknown>> = {
  "up-to-date": (context) => {
    context.onPullRequest({ "b.txt": "changed\n" });
    context.clone();
    return runIn(context, {});
  },
  updated: (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({ "b.txt": "base\n" });
    context.clone();
    return runIn(context, {});
  },
  "needs-human": (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({ "a.txt": seedWith(3, "base line") });
    context.clone();
    return runIn(context, {});
  },
  "checks-failed": (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({ "b.txt": "base\n" });
    context.clone();
    return runIn(context, {
      runChecks: () => Promise.resolve({ passed: false, detail: "no" }),
    });
  },
  "push-rejected": (context) => {
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({ "b.txt": "base\n" });
    context.clone();
    return runIn(context, {
      network: (cwd: string, args: string[]) => {
        if (args[0] === "push") throw new Error("rejected");
        return Promise.resolve(execGit(cwd, args));
      },
    });
  },
};

import { execFileSync } from "node:child_process";
import { gitChildEnv } from "./git-env.ts";
function execGit(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, env: gitChildEnv() });
}

function runIn(context: Context, overrides: Record<string, unknown>) {
  return runUpdateBranch(
    {
      pullRequest: 7,
      repositoryPath: context.checkout,
      stateDirectory: context.state,
    },
    context.dependencies(overrides),
  );
}

async function withScenario(body: (context: Context) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "update-branch-records-"));
  try {
    await body(scenario(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("every outcome is covered", () => {
  assert.deepEqual(
    Object.keys(OUTCOMES).sort(),
    [...UPDATE_BRANCH_OUTCOMES].sort(),
  );
});

for (const outcome of UPDATE_BRANCH_OUTCOMES)
  test(`a saved ${outcome} record does not block a review, a run or an explore`, () =>
    withScenario(async (context) => {
      await OUTCOMES[outcome]!(context);
      const saved = readdirSync(context.state).filter((name) =>
        name.startsWith("update-branch-"),
      );
      assert.equal(saved.length, 1);
      // Admission of review, run and explore each checks the directory for its own task id.
      await Promise.all(
        ["review-9", "task-1", "explore-4"].map((selectedTaskId) =>
          assertCanonicalAdmission({
            stateDirectory: context.state,
            selectedTaskId,
            repo: "owner/repo",
          }),
        ),
      );
    }));

test("a malformed update-branch record is still refused", () =>
  withScenario(async (context) => {
    for (const updateBranch of [
      undefined,
      { outcome: "bogus" },
      { outcome: 3 },
    ]) {
      writeFileSync(
        join(context.state, "update-branch-7-aa.json"),
        JSON.stringify({
          kind: "update-branch",
          taskId: "update-branch-7-aa",
          ...(updateBranch ? { updateBranch } : {}),
        }),
      );
      // oxlint-disable-next-line eslint/no-await-in-loop -- One malformed record at a time in the same file.
      await assert.rejects(
        assertCanonicalAdmission({
          stateDirectory: context.state,
          selectedTaskId: "review-9",
          repo: "owner/repo",
        }),
        /unrecognized status/u,
      );
    }
  }));

for (const [outcome, group] of [
  ["updated", "Recent outcomes"],
  ["needs-human", "Needs attention"],
] as const)
  test(`status files an ended ${outcome} update-branch record under ${group}`, () =>
    withScenario(async (context) => {
      await OUTCOMES[outcome]!(context);
      const lines: string[] = [];
      const log = console.log;
      console.log = (line: string) => lines.push(line);
      try {
        await runStatusCommand(["--state-dir", context.state, "--json"], {
          observeProcess: () => ({ state: "absent" }),
        } as never);
      } finally {
        console.log = log;
      }
      const [task] = (
        JSON.parse(lines.join("\n")) as {
          tasks: { group: string; saved: { outcome: string } }[];
        }
      ).tasks;
      assert.equal(task!.group, group);
      assert.equal(task!.saved.outcome, outcome);
    }));
