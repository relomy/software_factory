// Characterization (spec #614, Q8): the coordinator sets no commit author or committer identity. Commits are made
// by the model inside the sandbox with the checkout's own git identity; host git only fetches and pushes them, so
// pushed commits keep the operator's author and committer whatever writer, the GitHub App or an attended credential,
// pushes them. A later `commitIdentity` setting (spec #614, Q9) would change this deliberately, with its own tests.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { gitChildEnv } from "./git-env.ts";
import { fakeGithubApp } from "./github-app-fake.ts";
import { openWriterSession } from "./writer-session.ts";
import { writerFixture } from "./writer-session-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const IDENTITY_VARIABLE = /^(?:GIT_AUTHOR_|GIT_COMMITTER_|EMAIL$)/u;
const IDENTITY_CONFIG = /^(?:user|author|committer)\./iu;

function assertNoCommitIdentity(env: Record<string, string | undefined> = {}) {
  for (const [name, value] of Object.entries(env)) {
    assert.doesNotMatch(name, IDENTITY_VARIABLE);
    if (/^GIT_CONFIG_KEY_\d+$/u.test(name))
      assert.doesNotMatch(value ?? "", IDENTITY_CONFIG);
  }
}

const unexpectedGh = () => {
  throw new Error("unexpected GitHub access");
};

test("an attended writer session adds no environment, so it sets no commit author or committer identity", async (t) => {
  const f = await writerFixture(t);
  const attended = await openWriterSession(
    ["explore", "--repo", f.repo, "--issue", "1"],
    { gh: unexpectedGh, stateDirectory: f.state, preflight: undefined },
  );
  assert.equal(attended.gitAccess, undefined);
  assert.deepEqual(attended.secrets(), []);
});

test("the GitHub App writer sets no commit identity: a commit under its git environment keeps the checkout's author and committer", async (t) => {
  const f = await writerFixture(t);
  const app = fakeGithubApp({ installedOn: ["example/fixture"] });
  const session = await openWriterSession(
    [
      "explore",
      "--repo",
      f.repo,
      "--issue",
      "1",
      "--unattended",
      "--writer-app-key-file",
      await app.writeKey(f.privateDirectory),
      "--writer-app-client-id",
      app.clientId,
      "--writer-app-slug",
      app.slug,
    ],
    {
      gh: unexpectedGh,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: app.fetch,
    },
  );
  assert.equal((await session.identity()).mode, "github-app");
  assertNoCommitIdentity(session.gitAccess!.env);
  execFileSync("git", ["commit", "--allow-empty", "-qm", "probe"], {
    cwd: f.repo,
    env: { ...gitChildEnv(), ...session.gitAccess!.env },
  });
  assert.equal(
    git(f.repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>"),
    "Factory Test <factory@example.invalid>|Factory Test <factory@example.invalid>",
  );
});
