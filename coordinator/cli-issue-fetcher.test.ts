import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { quiet, withSource } from "./cli-independent-task-fixtures.ts";
import { fakeGithubApp } from "./github-app-fake.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// The issue read (then its blockers): the issue, then its comments, both through the REST API for each author's association.
const ISSUE_READ = [
  ["api", "repos/example/fixture/issues/7"],
  ["api", "repos/example/fixture/issues/7/comments", "--paginate", "--slurp"],
  [
    "api",
    "repos/example/fixture/issues/7/dependencies/blocked_by",
    "--paginate",
    "--slurp",
  ],
];

type Call = { argv: string[]; token: string | undefined };

// A `gh` runner that serves the issue read and fails every later call, so a run stops right after it.
function recordingGh() {
  const calls: Call[] = [];
  return {
    calls,
    gh: async (argv: string[], options?: { env?: Record<string, string> }) => {
      calls.push({ argv, token: options?.env?.GH_TOKEN });
      if (calls.length > ISSUE_READ.length)
        throw new Error("stop after the issue read");
      if (argv.includes("--paginate")) return JSON.stringify([[]]);
      return JSON.stringify({
        title: "Fixture",
        body: "Work",
        html_url: "https://github.com/example/fixture/issues/7",
        user: { login: "relomy" },
        author_association: "OWNER",
      });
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
      "https://github.com/example/fixture",
    );
    const plain = recordingGh();
    await assert.rejects(
      quiet(issueArgs(source, stateDir), {
        gh: plain.gh,
        createWriters: async () => {
          throw new Error("stop after the issue read");
        },
      }),
      /stop after the issue read/u,
    );
    assert.deepEqual(
      plain.calls,
      ISSUE_READ.map((argv) => ({ argv, token: undefined })),
    );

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
      /injected fetch used/u,
    );
    // The read names the run's inputs folder, beside the state, for the images of the issue.
    assert.deepEqual(fetched, [
      [
        "example/fixture",
        7,
        {
          inputsDirectory: join(
            resolve(stateDir),
            "inputs",
            "github-example-fixture-issue-7",
          ),
        },
      ],
    ]);
    assert.deepEqual(injected.calls, []);
  }));

test("under writer access the issue is read through the writer gh with the full argv, replacing an injected fetchIssue", () =>
  withSource(async ({ source, stateDir }) => {
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture",
    );
    const writerRoot = await mkdtemp(join(homedir(), ".factory-fetcher-test-"));
    try {
      const app = fakeGithubApp({
        installedOn: ["example/fixture"],
        token: "synthetic-writer-canary",
      });
      const file = await app.writeKey(writerRoot);
      const recorded = recordingGh();
      let injectedCalls = 0;
      // Every gh call after the issue read fails, so the run stops there.
      const code = await quiet(
        issueArgs(
          source,
          stateDir,
          "--unattended",
          ...["--writer-app-key-file", file],
          ...["--writer-app-client-id", app.clientId],
          ...["--writer-app-slug", app.slug],
        ),
        {
          fetch: app.fetch,
          gh: recorded.gh,
          fetchIssue: async () => {
            injectedCalls++;
            throw new Error("injected fetch used");
          },
        },
      );
      assert.notEqual(code, 0);
      assert.equal(injectedCalls, 0);
      assert.deepEqual(
        recorded.calls.slice(0, ISSUE_READ.length),
        ISSUE_READ.map((argv) => ({ argv, token: "synthetic-writer-canary" })),
      );
    } finally {
      await rm(writerRoot, { recursive: true, force: true });
    }
  }));
