// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createActivityTracker,
  createGhWriters,
  createImplementationWriters,
} from "./gh.ts";
import { createExploreGithub } from "./explore.ts";
import { fakeWriterSession } from "./writer-session-fake.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { fakeGh } from "./gh-fake.ts";

test("createGhWriters: each mode that writes gives usable writers and the session's identity", async () => {
  for (const mode of ["explicit-credential", "gh-fallback"] as const) {
    const session = fakeWriterSession({
      mode,
      login: "who",
      gh: fakeGh({}),
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const writers = await createGhWriters({
      repo: "o/r",
      issue: 7,
      repositoryPath: ".",
      session,
    });
    assert.deepEqual(writers.identity, { mode, login: "who" });
    assert.equal(typeof writers.reporter.publish, "function");
    assert.equal(typeof writers.publication.git.publishBranch, "function");
    assert.equal(writers.publication.base, "main");
    assert.equal(typeof writers.discussionReader, "function");
  }
});

test("a none session cannot build writers, a label tracker or an Explore adapter", () => {
  // Never called: the proof is that each line below is a type error, which `npm run typecheck` checks.
  const typeOnly = () => {
    const session = fakeWriterSession({ mode: "none" });
    // @ts-expect-error A `none` session offers no write operation: the writers take only a session that can write.
    void createGhWriters({ repo: "o/r", repositoryPath: ".", session });
    // @ts-expect-error The label tracker writes labels: it takes only a session that can write.
    void createActivityTracker({ repo: "o/r", session });
    // @ts-expect-error The Explore adapter publishes a report: it takes only a session that can write.
    void createExploreGithub({ repo: "o/r", session });
  };
  assert.equal(typeof typeOnly, "function");
});

test("discussion uses the source repository and PR repository independently", async () => {
  const gh = fakeGh({
    "repos/source/repo/issues/7/comments": [[{ body: "source comment" }]],
    "repos/source/repo/issues/7": { body: "source body" },
    "repos/o/r/issues/12/comments": [[{ body: "PR comment" }]],
    "repos/o/r/pulls/12/comments": [[]],
    "repos/o/r/pulls/12/reviews": [[]],
  });
  const writers = await createGhWriters({
    repo: "o/r",
    issue: 12,
    repositoryPath: ".",
    session: fakeWriterSession({ mode: "gh-fallback", gh }),
  });
  assert.deepEqual(
    await writers.discussionReader({
      sourceIssue: { repo: "source/repo", issue: 7 },
      pullRequest: { number: 12 },
    }),
    [
      "issue #7 (unknown): source body",
      "issue #7 comment (unknown): source comment",
      "pull request #12 comment (unknown): PR comment",
    ]
  );
  assert.deepEqual(
    await writers.discussionReader({
      sourceIssue: undefined,
      pullRequest: { number: 12 },
    }),
    ["pull request #12 comment (unknown): PR comment"]
  );
});

test("implementation wiring: identity from the session, repo inferred from origin, PR base main, issue is the report target", async () => {
  const dir = createScratchRepo(await mkdtemp(join(tmpdir(), "wiring-")));
  try {
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:owner/name.git"],
      { cwd: dir }
    );
    for (const mode of ["explicit-credential", "gh-fallback"] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const writers = await createImplementationWriters({
        repositoryPath: dir,
        issue: 5,
        session: fakeWriterSession({ mode, gh: fakeGh({}) }),
      });
      assert.equal(writers.identity.mode, mode);
      assert.deepEqual(
        {
          repo: writers.report.repo as string,
          issue: writers.report.issue as number,
        },
        { repo: "owner/name", issue: 5 }
      );
      assert.equal(writers.publication.base, "main");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
