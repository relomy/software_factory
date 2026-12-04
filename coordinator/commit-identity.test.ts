// Characterization (spec #614, Q8): the coordinator sets no commit author or committer identity. Commits are made
// by the model inside the sandbox with the checkout's own git identity; host git only fetches and pushes them, so
// pushed commits keep the operator's author and committer whatever writer credential, token file or GitHub App,
// pushes them. A later `commitIdentity` setting (spec #614, Q9) would change this deliberately, with its own tests.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { gitChildEnv } from "./git-env.ts";
import { fakeGithubApp } from "./github-app-fake.ts";
import { writerAccess } from "./writer-access.mjs";
import { writerFixture } from "./writer-access-fixtures.ts";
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

test("the coordinator's writer environment sets no commit author or committer identity", async (t) => {
  const f = await writerFixture(t);
  const request = ["explore", "--repo", f.repo, "--issue", "1"];
  const attended = await writerAccess(request, {
    gh: unexpectedGh,
    stateDirectory: f.state,
    preflight: undefined,
  });
  assert.deepEqual(Object.keys(attended), ["args"]);
  const unattended = await writerAccess(
    [...request, "--unattended", "--writer-token-file", f.tokenFile],
    { gh: unexpectedGh, stateDirectory: f.state, preflight: undefined }
  );
  assertNoCommitIdentity(unattended.env);
  assertNoCommitIdentity(unattended.access!.env);
  // A commit made under the coordinator's unattended git environment keeps the checkout's own identity.
  execFileSync("git", ["commit", "--allow-empty", "-qm", "probe"], {
    cwd: f.repo,
    env: { ...gitChildEnv(), ...unattended.access!.env },
  });
  assert.equal(
    git(f.repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>"),
    "Factory Test <factory@example.invalid>|Factory Test <factory@example.invalid>"
  );
});

test("the GitHub App writer sets no commit identity: a commit under its git environment keeps the checkout's author and committer", async (t) => {
  const f = await writerFixture(t);
  const app = fakeGithubApp({ installedOn: ["example/fixture"] });
  const session = await writerAccess(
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
    }
  );
  assert.equal(session.identity?.login, "factory-fixture[bot]");
  assertNoCommitIdentity(session.env);
  assertNoCommitIdentity(session.access!.env);
  execFileSync("git", ["commit", "--allow-empty", "-qm", "probe"], {
    cwd: f.repo,
    env: { ...gitChildEnv(), ...session.access!.env },
  });
  assert.equal(
    git(f.repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>"),
    "Factory Test <factory@example.invalid>|Factory Test <factory@example.invalid>"
  );
});
