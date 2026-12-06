// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createGhWriters,
  createImplementationWriters,
  resolveWriterIdentity,
} from "./gh.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { fakeGh } from "./gh-fake.ts";

// The parent is untyped JavaScript: its inferred options leave out the properties it reads without a default.
type IdentityOptions = Parameters<typeof resolveWriterIdentity>[0];

test("writer identity: explicit credential is recorded, with the gh login when resolvable", async () => {
  const gh = fakeGh({ "api user": "svc-bot\n" });
  const identity = await resolveWriterIdentity({
    credential: "tok",
    gh,
  } as IdentityOptions);
  assert.deepEqual(identity, { mode: "explicit-credential", login: "svc-bot" });
  assert.equal(gh.calls[0]!.env!.GH_TOKEN, "tok");
});

test("writer identity: no credential falls back to the current gh login, visibly", async () => {
  const gh = fakeGh({ "api user": "alewando\n" });
  assert.deepEqual(await resolveWriterIdentity({ gh }), {
    mode: "gh-fallback",
    login: "alewando",
  });
  assert.equal(gh.calls[0]!.env?.GH_TOKEN, undefined);
});

test("writer identity: unresolvable login is null, not an error", async () => {
  const gh = fakeGh({ "api user": new Error("not logged in") });
  assert.deepEqual(
    await resolveWriterIdentity({ credential: "  ", gh } as IdentityOptions),
    {
      mode: "gh-fallback",
      login: null,
    }
  );
  assert.deepEqual(
    await resolveWriterIdentity({
      credential: { token: "t" },
      gh,
    } as IdentityOptions),
    { mode: "explicit-credential", login: null }
  );
});

test("createGhWriters: explicit credential vs gh fallback produce usable writers and identity", async () => {
  for (const credential of ["tok", undefined]) {
    const gh = fakeGh({ "api user": "who\n" });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    const writers = await createGhWriters({
      repo: "o/r",
      issue: 7,
      credential,
      repositoryPath: ".",
      gh,
    } as Parameters<typeof createGhWriters>[0]);
    assert.equal(
      writers.identity.mode,
      credential ? "explicit-credential" : "gh-fallback"
    );
    assert.equal(writers.identity.login, "who");
    assert.equal(typeof writers.reporter.publish, "function");
    assert.equal(typeof writers.publication.git.publishBranch, "function");
    assert.equal(writers.publication.base, "main");
    assert.equal(typeof writers.discussionReader, "function");
  }
});

test("discussion uses the source repository and PR repository independently", async () => {
  const gh = fakeGh({
    "api user": "who",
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
    gh,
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

test("implementation wiring: token from env, repo inferred from origin, PR base main, issue is the report target", async () => {
  const dir = createScratchRepo(await mkdtemp(join(tmpdir(), "wiring-")));
  try {
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:owner/name.git"],
      { cwd: dir }
    );
    for (const [env, mode] of [
      [{ FACTORY_WRITER_TOKEN: "t" }, "explicit-credential"],
      [{}, "gh-fallback"],
    ]) {
      const gh = fakeGh({ "api user": "u\n" });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      const writers = await createImplementationWriters({
        repositoryPath: dir,
        issue: 5,
        env,
        gh,
      } as Parameters<typeof createImplementationWriters>[0]);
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
