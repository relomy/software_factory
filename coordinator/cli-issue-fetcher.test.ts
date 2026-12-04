import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { quiet, withSource } from "./cli-independent-task-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const ISSUE_VIEW = [
  "issue",
  "view",
  "7",
  "--repo",
  "example/fixture",
  "--json",
  "title,body,comments,url",
];

type Call = { argv: string[]; token: string | undefined };

// A `gh` runner that serves the issue once and fails every later call, so a run stops right after its issue read.
function recordingGh() {
  const calls: Call[] = [];
  return {
    calls,
    gh: async (argv: string[], options?: { env?: Record<string, string> }) => {
      calls.push({ argv, token: options?.env?.GH_TOKEN });
      if (calls.length > 1) throw new Error("stop after the issue read");
      return JSON.stringify({ title: "Fixture", body: "Work", comments: [] });
    },
  };
}

const issueArgs = (source: string, stateDir: string, ...extra: string[]) => [
  "run",
  "--repo",
  source,
  "--issue",
  "7",
  "--state-dir",
  stateDir,
  ...extra,
];

test("without writer access the issue is read through the given gh and an injected fetchIssue is honoured", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture"
    );
    const plain = recordingGh();
    await assert.rejects(
      quiet(issueArgs(source, stateDir), {
        gh: plain.gh,
        createWriters: async () => {
          throw new Error("stop after the issue read");
        },
      }),
      /stop after the issue read/u
    );
    assert.deepEqual(plain.calls, [{ argv: ISSUE_VIEW, token: undefined }]);

    const injected = recordingGh();
    const fetched: unknown[][] = [];
    await assert.rejects(
      quiet(issueArgs(source, stateDir), {
        gh: injected.gh,
        fetchIssue: async (...input) => {
          fetched.push(input);
          throw new Error("injected fetch used");
        },
      }),
      /injected fetch used/u
    );
    assert.deepEqual(fetched, [["example/fixture", 7]]);
    assert.deepEqual(injected.calls, []);
  }));

test("under writer access the issue is read through the writer gh with the full argv, replacing an injected fetchIssue", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture"
    );
    const writerRoot = await mkdtemp(join(homedir(), ".factory-fetcher-test-"));
    try {
      const file = join(writerRoot, "writer");
      await writeFile(file, "synthetic-writer-canary\n", { mode: 0o600 });
      const recorded = recordingGh();
      let injectedCalls = 0;
      await assert.rejects(
        quiet(
          issueArgs(
            source,
            stateDir,
            "--unattended",
            "--writer-token-file",
            file
          ),
          {
            gh: recorded.gh,
            fetchIssue: async () => {
              injectedCalls++;
              throw new Error("injected fetch used");
            },
          }
        ),
        /GitHub access failed/u
      );
      assert.equal(injectedCalls, 0);
      assert.deepEqual(recorded.calls[0], {
        argv: ISSUE_VIEW,
        token: "synthetic-writer-canary",
      });
    } finally {
      await rm(writerRoot, { recursive: true, force: true });
    }
  }));
