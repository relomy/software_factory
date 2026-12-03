// Test-only fixtures for the writer seam: a source checkout with an HTTPS github.com origin under the test
// temporary directory, and an owner-only private directory under the isolated home for writer credential files.
// The writer guard refuses credential files under temporary directories, so the private directory is in the home.
// `appFixture` adds a GitHub App key and a fake App API (`github-app-fake.ts`) to that checkout.
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { gitChildEnv } from "./git-env.ts";
import { fakeGithubApp, type FakeGithubAppOptions } from "./github-app-fake.ts";
import { writerAccess } from "./writer-access.mjs";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const SYNTHETIC_WRITER_TOKEN = "synthetic-writer-canary";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

// An owner-only private directory (mkdtemp creates it 0700) under the isolated home, removed after the test.
export async function privateDirectory(t: TestContext) {
  const directory = await mkdtemp(join(homedir(), ".factory-writer-private-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export async function writerFixture(t: TestContext) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), ".factory-writer-test-"))
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await privateDirectory(t);
  const repo = createScratchRepo(join(root, "source"));
  git(
    repo,
    "remote",
    "add",
    "origin",
    "https://github.com/example/fixture.git"
  );
  git(repo, "commit", "--allow-empty", "-qm", "seed");
  const tokenFile = join(directory, "writer");
  await writeFile(tokenFile, `${SYNTHETIC_WRITER_TOKEN}\n`, { mode: 0o600 });
  return {
    root,
    repo,
    state: join(root, "state"),
    privateDirectory: directory,
    tokenFile,
  };
}

interface GhCall {
  args: string[];
  env?: Record<string, string>;
}

// An unattended Explore request for the GitHub App writer over a fake App API, and a `gh` that records its calls.
export async function appFixture(
  t: TestContext,
  options: FakeGithubAppOptions = { installedOn: ["example/fixture"] }
) {
  const f = await writerFixture(t);
  const app = fakeGithubApp(options);
  const keyFile = await app.writeKey(f.privateDirectory);
  const calls: GhCall[] = [];
  const gh = async (
    args: string[],
    { env }: { env?: Record<string, string> } = {}
  ) => {
    calls.push({ args, env });
    return "[]";
  };
  const appArgs = (key = keyFile) => [
    "--unattended",
    "--writer-app-key-file",
    key,
    "--writer-app-client-id",
    app.clientId,
    "--writer-app-slug",
    app.slug,
  ];
  const request = (command = "explore", key = keyFile) => [
    command,
    "--repo",
    f.repo,
    "--issue",
    "1",
    "--state-dir",
    f.state,
    ...appArgs(key),
  ];
  const access = (args = request()) =>
    writerAccess(args, {
      gh,
      stateDirectory: f.state,
      preflight: undefined,
      fetch: app.fetch,
    });
  return { ...f, app, keyFile, calls, gh, request, access };
}
