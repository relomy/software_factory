// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { privateGitSetup } from "./private-git-setup.ts";

test("prepared Git rewrites preserve prefix-sharing locked Git origins", async (t) => {
  const root = await mkdtemp(join(homedir(), ".factory-rewrites-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "repo");
  const grantsDirectory = join(root, "grants");
  createScratchRepo(source);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
  git("remote", "add", "origin", "https://github.com/fixture/consumer");
  git("commit", "--allow-empty", "-qm", "dependency pin");
  const pin = git("rev-parse", "HEAD");
  const upstream = "fixture/dependency";
  const origin = `https://github.com/${upstream}`;
  const alternate = "https://github.com/Fixture/Dependency.git";
  const sibling = `${origin}-tools`;
  const siblingWithSuffix = `${origin}.git-extra`;
  const lock = (name: string, url: string) =>
    `[[package]]\nname = "${name}"\nsource = { git = "${url}" }\n`;
  const recordLock = async (contents: string) => {
    await writeFile(join(source, "uv.lock"), contents);
    git("add", "uv.lock");
    git("commit", "-qm", "record lock");
    return { cwd: source, revision: git("rev-parse", "HEAD") };
  };
  const tokenFile = join(grantsDirectory, "reader.token");
  await mkdir(grantsDirectory, { mode: 0o700 });
  await writeFile(tokenFile, "github_pat_fixture", { mode: 0o600 });
  const grant = { upstream, credential: "reader" };
  await writeFile(
    join(grantsDirectory, "grants.json"),
    JSON.stringify({ "fixture/consumer": { dep: grant, alias: grant } }),
    { mode: 0o600 }
  );
  const fetches: string[] = [];
  const prepare = privateGitSetup({
    sourcePath: source,
    directory: join(root, "inputs"),
    grantsDirectory,
    executeGit: async (args, options) => {
      const requested = args.find((arg) => arg === origin || arg === alternate);
      if (args.includes("fetch")) {
        assert.ok(requested, "fixture fetches must use the local source");
        fetches.push(requested);
        args = args.map((arg) => (arg === requested ? source : arg));
      }
      return execFileSync("git", args, { ...options, encoding: "utf8" });
    },
  });
  const request = await recordLock(
    lock("dep", `${origin}?rev=main#${pin}`) +
      lock("alias", `HTTPS://GITHUB.COM/Fixture/Dependency.git#${pin}`) +
      lock(
        "tools",
        `HTTPS://GITHUB.COM:443/fixture/dependency-tools?rev=main#${pin}`
      ) +
      lock("extra", `${siblingWithSuffix}@main#${pin}`)
  );
  const input = await prepare(request);
  assert.ok(input);
  assert.deepEqual(fetches, [origin, alternate]);
  const resolve = (url: string) =>
    execFileSync("git", ["ls-remote", "--get-url", url], {
      cwd: input.directory,
      env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: input.gitConfig },
      encoding: "utf8",
    }).trim();
  for (const [index, url] of [origin, alternate].entries()) {
    assert.equal(
      resolve(url),
      pathToFileURL(join(input.directory, `input-${index}.git`)).href
    );
  }
  assert.equal(resolve(sibling), sibling);
  assert.equal(resolve(siblingWithSuffix), siblingWithSuffix);
  await input.cleanup();

  const unsupported = await recordLock(lock("dep", `${origin}/#${pin}`));
  await assert.rejects(prepare(unsupported), /unapproved upstream/u);
  assert.deepEqual(fetches, [origin, alternate]);
});
