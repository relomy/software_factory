// Shared fixture of the unattended writer tests: a source checkout with an HTTPS github.com origin under the
// test temporary directory, a GitHub App key under the isolated home with a fake App API (`github-app-fake.ts`)
// installed on that checkout's repository. Not a test file.
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGithubApp } from "./github-app-fake.ts";
import { openWriterSession } from "./writer-session.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// The token the fake App mints for every unattended fixture run, so stand-in transports can expect it.
export const SYNTHETIC_APP_TOKEN = "synthetic-writer-canary";

/**
 * A stand-in `gh` for `run --issue` that serves its two opening calls, the issue and then its comments, written by the
 * operator, an owner. Every later call gets `undefined`, for the test to answer as it needs. The session's guarded
 * runner does not pass the call's operation label on, so the calls are told apart by order.
 */
export function issueReadServer() {
  let reads = 0;
  return () => {
    reads++;
    if (reads === 1)
      return JSON.stringify({
        title: "Fixture",
        body: "Work",
        html_url: "https://github.com/example/fixture/issues/1",
        user: { login: "operator" },
        author_association: "OWNER",
      });
    if (reads <= 3) return JSON.stringify([[]]);
    return undefined;
  };
}

/** What each unattended test body receives: the checkout, the App key file, the `run --unattended` arguments and the
 * fake App API's `fetch`, which every writer session of the fixture needs. */
export interface UnattendedFixture {
  root: string;
  repo: string;
  file: string;
  state: string;
  args: string[];
  fetch: ReturnType<typeof fakeGithubApp>["fetch"];
  app: ReturnType<typeof fakeGithubApp>;
}

// openWriterSession for `run --unattended`, whose session always carries guarded git access; narrowed here once.
export async function unattendedWriterAccess(
  args: string[],
  options: Parameters<typeof openWriterSession>[1],
) {
  const session = await openWriterSession(args, options);
  const { gitAccess } = session;
  assert.ok(gitAccess, "an unattended session has git access");
  return { ...session, gitAccess };
}

// `root` is canonical: macOS tmpdir() is a symlink, and sandboxReadRoots lstat's
// entries under realpaths, so path-exact fs.lstat mocks must see the same form.
// The key lives under `keyParent`, which decides which read root holds it.
export async function fixture(
  body: (fixture: UnattendedFixture) => Promise<void>,
  parent = tmpdir(),
  keyParent = homedir(),
) {
  const root = await realpath(
    await mkdtemp(join(parent, ".factory-writer-test-")),
  );
  const writerRoot = await mkdtemp(
    join(keyParent, ".factory-writer-key-test-"),
  );
  try {
    const repo = createScratchRepo(join(root, "source"));
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "user.name", "Test");
    git(
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/example/fixture.git",
    );
    await writeFile(
      join(repo, ".factory.json"),
      JSON.stringify({ checks: ["true"] }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "seed");
    const app = fakeGithubApp({
      installedOn: ["example/fixture"],
      token: SYNTHETIC_APP_TOKEN,
    });
    const file = await app.writeKey(writerRoot);
    const state = join(root, "state");
    const args = [
      "run",
      "--repo",
      repo,
      "--issue",
      "1",
      "--state-dir",
      state,
      "--unattended",
      ...["--writer-app-key-file", file],
      ...["--writer-app-client-id", app.clientId],
      ...["--writer-app-slug", app.slug],
    ];
    await body({ root, repo, file, state, args, fetch: app.fetch, app });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(writerRoot, { recursive: true, force: true });
  }
}
