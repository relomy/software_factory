// `review --pr` runs: the saved association reaches the review path, admission refuses beside another unresolved
// record, repeated requests mint new review tasks and leave existing records untouched, and the writers keep a
// rejected push's hook output under the review task's diagnostics directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createImplementationWriters } from "./gh.ts";
import { fakeGithubApp } from "./github-app-fake.ts";
import {
  reviewRecords,
  runCli,
  SAVED_ID,
  snapshot,
  thrownMessage,
  withReviewRequest,
} from "./review-request-fixture.ts";
import type { CreateWriters } from "./review-admission.ts";
import type { WithSession } from "./cli-dependencies.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// withReviewRequest points HOME at its fixture while a test runs; the real home is read once, at import.
const operatorHome = homedir();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The fields of a saved review record the tests read. */
interface ReviewRecord {
  sourceAssociation: unknown;
  activity: { policy: unknown; sync: { status: unknown } };
  publication: { branch: unknown; pullRequest: { number: unknown } };
}

// A saved review record holds its activity and its publication; parsed JSON is checked here before a test reads it.
function isReviewRecord(value: unknown): value is ReviewRecord {
  return (
    isRecord(value) &&
    isRecord(value.activity) &&
    isRecord(value.activity.sync) &&
    isRecord(value.publication) &&
    isRecord(value.publication.pullRequest)
  );
}

test("a review request passes the saved association to the review path, so admission and activity run", () =>
  withReviewRequest({}, async ({ tracker, created, deps, canonical, args }) => {
    const out = await runCli(args(), deps);
    assert.equal(out.thrown, undefined);
    assert.notEqual(out.code, 0, "the review ends checks-failed");
    const [name] = await reviewRecords(canonical);
    assert.ok(name);
    const saved: unknown = JSON.parse(
      await readFile(join(canonical, name), "utf8")
    );
    assert.ok(isReviewRecord(saved));
    const id = name.replace(/\.json$/u, "");
    // Never the PR text's `Closes #999`, only the saved association.
    assert.deepEqual(saved.sourceAssociation, { repo: "o/r", issue: 12 });
    assert.equal(saved.activity.policy, "enabled");
    assert.equal(saved.activity.sync.status, "confirmed");
    // The checkout is o/r, so the writers' own tracker serves the activity label; no second tracker is built.
    assert.deepEqual(created, []);
    const writes = tracker.calls
      .filter((call) => call.operation !== "read")
      .map(({ signal: _signal, ...call }) => call);
    assert.deepEqual(writes, [
      { operation: "add", repo: "o/r", issue: 12, label: "agent:in-progress" },
      {
        operation: "remove",
        repo: "o/r",
        issue: 12,
        label: "agent:in-progress",
      },
    ]);
    assert.deepEqual(
      [...new Set(tracker.calls.map((call) => call.issue))],
      [12]
    );
    assert.equal(saved.publication.pullRequest.number, 7);
    assert.equal(saved.publication.branch, `factory/${SAVED_ID}`);
    assert.match(id, /^review-7-[a-f0-9]{8}$/u);
    assert.match(out.out.join("\n"), new RegExp(`"taskId": "${id}"`, "u"));
  }));

test("a review request supplies source issue text to the phase task", () =>
  withReviewRequest({}, async ({ deps, args }) => {
    let seen: { title?: string; request?: string } | undefined;
    let discussionSource: unknown;
    const withIssue = {
      ...deps,
      createWriters: async (
        ...input: Parameters<typeof deps.createWriters>
      ) => ({
        ...(await deps.createWriters(...input)),
        discussionReader: async (request: { sourceIssue?: unknown }) => {
          discussionSource = request.sourceIssue;
          return [];
        },
      }),
      fetchIssue: async (repo: string, issue: number) => {
        assert.equal(repo, "o/r");
        assert.equal(issue, 12);
        return { title: "Original request", body: "Acceptance criteria" };
      },
      createPhaseRunner: async () => ({
        async run(
          phase: string,
          options: { task: { title?: string; request?: string } }
        ) {
          seen = options.task;
          if (phase === "checks") return { result: "passed" };
          return { result: "failed", findings: ["red"] };
        },
      }),
    };
    return runCli(args(), withIssue).then(() => {
      assert.equal(seen?.title, "Original request");
      assert.equal(seen?.request, "Acceptance criteria");
      assert.deepEqual(discussionSource, { repo: "o/r", issue: 12 });
    });
  }));

test("an unmarked PR review says no source issue is available", () =>
  withReviewRequest({ pr: { body: "ordinary PR" } }, async ({ deps, args }) => {
    let request: string | undefined;
    const withoutIssue = {
      ...deps,
      createPhaseRunner: async () => ({
        async run(_phase: string, options: { task: { request?: string } }) {
          request = options.task.request;
          return { result: "failed", findings: ["red"] };
        },
      }),
    };
    await runCli(args(), withoutIssue);
    assert.equal(
      request,
      "No source issue is available for this pull request."
    );
  }));

test("a review request is refused by admission while another unresolved record exists", () =>
  withReviewRequest(
    {
      extraRecords: {
        "stuck.json": {
          taskId: "stuck",
          status: "running",
          sourceAssociation: { repo: "o/r", issue: 40 },
        },
      },
    },
    async ({ created, phases, deps, canonical, args }) => {
      const out = await runCli(args(), deps);
      assert.match(
        thrownMessage(out),
        /stuck\.json.*unresolved running execution/u
      );
      assert.deepEqual(out.out, []);
      assert.deepEqual(phases, []);
      assert.deepEqual(created, []);
      assert.deepEqual(await reviewRecords(canonical), []);
    }
  ));

test("repeated review requests mint new review task ids and modify no existing record, report or retained work", () =>
  withReviewRequest({}, async ({ deps, canonical, args }) => {
    const before = await snapshot(canonical);
    const first = await runCli(args(), deps);
    const second = await runCli(args(), deps);
    assert.equal(first.thrown, undefined);
    assert.equal(second.thrown, undefined);
    const ids = (await reviewRecords(canonical)).map((name) =>
      name.replace(/\.json$/u, "")
    );
    assert.equal(new Set(ids).size, 2, "each request is a new review task");
    const after = await snapshot(canonical);
    // Everything that existed before (saved record, report, retained work) is byte-for-byte unchanged.
    for (const key of Object.keys(before))
      assert.equal(after[key], before[key], `${key} is unchanged`);
  }));

// The fixture's origin is a local bare repository. This `git` stand-in sends the GitHub URL (and a fetch of `origin`)
// there and hands descriptor 3, the hook supervisor's pipe, through to the real git.
const gitStandIn = (remote: string) => `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'fetch' && args.includes('origin'))
  args[args.indexOf('origin')] = ${JSON.stringify(remote)};
if (args[0] === 'push')
  args[args.indexOf('https://github.com/o/r.git')] = ${JSON.stringify(remote)};
const result = spawnSync('/usr/bin/git', args, {
  stdio: args[0] === 'push' ? [0, 1, 2, 3] : 'inherit',
});
process.exit(result.status ?? 1);
`;

test("review --pr gives its writers the review task's diagnostics directory, so a hook-rejected push keeps its output tail", () =>
  withReviewRequest(
    {},
    async ({ root, repository, remote, prHead, deps, canonical, args }) => {
      git(
        repository,
        "remote",
        "set-url",
        "origin",
        "https://github.com/o/r.git"
      );
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "git"), gitStandIn(remote), { mode: 0o700 });
      await writeFile(
        join(repository, ".git", "hooks", "pre-push"),
        `#!${process.execPath}\nprocess.stderr.write('hook-tail-marker\\n');\nprocess.exitCode = 1;\n`,
        { mode: 0o700 }
      );
      // openWriterSession refuses an App key under a temporary directory, so it lives in the operator's real home.
      const tokenDirectory = await mkdtemp(
        join(operatorHome, ".factory-review-key-test-")
      );
      const app = fakeGithubApp({
        installedOn: ["o/r"],
        token: "synthetic-writer-canary",
      });
      const keyFile = await app.writeKey(tokenDirectory);
      let writers:
        Awaited<ReturnType<typeof createImplementationWriters>> | undefined;
      const unattended = {
        ...deps,
        fetch: app.fetch,
        gh: async (ghArgs: string[]) =>
          ghArgs[0] === "issue"
            ? JSON.stringify({ title: "Source issue", body: "Source request" })
            : "fixture-writer",
        // Real writers (so the real publisher), reading the pull request through the fixture's tracker.
        createWriters: async (
          options: WithSession<Parameters<CreateWriters>[0]>
        ) => {
          writers = await createImplementationWriters(options);
          return { ...writers, tracker: (await deps.createWriters()).tracker };
        },
      };
      const previous = process.env.PATH;
      process.env.PATH = `${bin}:${previous}`;
      try {
        const out = await runCli(
          args(
            "--unattended",
            ...["--writer-app-key-file", keyFile],
            ...["--writer-app-client-id", app.clientId],
            ...["--writer-app-slug", app.slug]
          ),
          unattended
        );
        assert.equal(out.thrown, undefined);
        assert.ok(writers);
        let tailPath: string | undefined;
        await assert.rejects(
          writers.publication.git.publishBranch({
            branch: "factory/diagnostic",
            commit: prHead,
            startingCommit: git(repository, "rev-parse", "main"),
          }),
          (error) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /hook failure; git push/u);
            tailPath = /hook-output=(\S+)\)/u.exec(error.message)?.[1];
            return true;
          }
        );
        assert.ok(tailPath, "the failure reports hook-output=");
        assert.match(
          tailPath,
          new RegExp(
            `^${join(canonical, "diagnostics", "review-7-").replaceAll(".", "\\.")}[0-9a-f]{8}/push-hook-output-tail\\.log$`,
            "u"
          )
        );
        assert.match(await readFile(tailPath, "utf8"), /hook-tail-marker/u);
      } finally {
        process.env.PATH = previous;
        await rm(tokenDirectory, { recursive: true, force: true });
      }
    }
  ));
