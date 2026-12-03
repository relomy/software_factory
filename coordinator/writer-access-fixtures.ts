// Test-only fixtures for the writer seam: a source checkout with an HTTPS github.com origin under the test
// temporary directory, and an owner-only private directory under the isolated home for writer credential files.
// The writer guard refuses credential files under temporary directories, so the private directory is in the home.
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { gitChildEnv } from "./git-env.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";

export const SYNTHETIC_WRITER_TOKEN = "synthetic-writer-canary";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
  }).trim();

export async function writerFixture(
  t: TestContext,
  { origin = "https://github.com/example/fixture.git" } = {}
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), ".factory-writer-test-"))
  );
  // mkdtemp creates the directory owner-only (0700).
  const privateDirectory = await mkdtemp(
    join(homedir(), ".factory-writer-private-")
  );
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(privateDirectory, { recursive: true, force: true });
  });
  const repo = createScratchRepo(join(root, "source"));
  git(repo, "remote", "add", "origin", origin);
  git(repo, "commit", "--allow-empty", "-qm", "seed");
  const tokenFile = join(privateDirectory, "writer");
  await writeFile(tokenFile, `${SYNTHETIC_WRITER_TOKEN}\n`, { mode: 0o600 });
  return {
    root,
    repo,
    state: join(root, "state"),
    privateDirectory,
    tokenFile,
  };
}
