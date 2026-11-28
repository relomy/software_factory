import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import { writerAccess } from "./writer-access.mjs";

test("private setup prepares exactly the tracked pin for the matching grant without retaining credentials", async (t) => {
  const root = await mkdtemp(join(homedir(), ".factory-private-git-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "repo");
  const grantsDirectory = join(root, "grants");
  createScratchRepo(source);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(source, "remote", "add", "origin", "git@github.com:Fixture/Consumer.git");
  git(source, "commit", "--allow-empty", "-qm", "dependency pin");
  const pin = git(source, "rev-parse", "HEAD");
  const origin = "https://github.com/fixture/dependency";
  const lock = (url: string) =>
    `[[package]]\nname = "dep"\nsource = { git = "${url}" }\n`;
  const lockPath = join(source, "uv.lock");
  await writeFile(lockPath, lock(`${origin}?rev=main#${pin}`));
  git(source, "add", "uv.lock");
  git(source, "commit", "-qm", "record dependency");
  const revision = git(source, "rev-parse", "HEAD");
  await writeFile(
    lockPath,
    lock("https://github.com/other/dependency#untracked")
  );
  await mkdir(grantsDirectory, { mode: 0o700 });
  await writeFile(
    join(grantsDirectory, "grants.json"),
    JSON.stringify({
      "fixture/consumer": {
        dep: { upstream: "fixture/dependency", credential: "reader" },
      },
    }),
    { mode: 0o600 }
  );
  const token = "github_pat_fixture_not_a_live_credential";
  await writeFile(join(grantsDirectory, "reader.token"), token, {
    mode: 0o600,
  });
  let fetches = 0;
  let failFetch = false;
  let failInit = false;
  const makePrepare = (writerToken?: string) =>
    privateGitSetup({
      sourcePath: source,
      directory: join(root, "inputs"),
      grantsDirectory,
      writerToken,
      executeGit: async (args, options) => {
        if (failInit && args[0] === "init") throw new Error(token);
        const fetch = args.includes("fetch");
        if (fetch) {
          fetches++;
          assert.ok(args.includes(origin));
          assert.ok(args.includes(`${pin}:refs/heads/prepared`));
          assert.equal(
            options.env.GIT_CONFIG_KEY_0,
            `http.${origin}.extraHeader`
          );
          if (failFetch) throw new Error(token);
        } else {
          assert.equal(options.env.GIT_CONFIG_VALUE_0, undefined);
        }
        return execFileSync(
          "git",
          args.map((arg) => (fetch && arg === origin ? source : arg)),
          {
            ...options,
            encoding: "utf8",
          }
        );
      },
    });
  const prepare = makePrepare();
  const request = { cwd: source, revision };
  const writer = await writerAccess(
    ["run", "--writer-token-file", join(grantsDirectory, "reader.token")],
    {
      stateDirectory: join(root, "state"),
      preflight: undefined,
      gh: async () =>
        assert.fail("local credential comparison requires no GitHub access"),
    }
  );
  await assert.rejects(
    makePrepare(writer.env?.FACTORY_WRITER_TOKEN)(request),
    /must differ from the GitHub writer credential/u
  );
  const previousWriterToken = process.env.FACTORY_WRITER_TOKEN;
  process.env.FACTORY_WRITER_TOKEN = token;
  try {
    await assert.rejects(
      prepare(request),
      /must differ from the GitHub writer credential/u
    );
  } finally {
    if (previousWriterToken === undefined)
      delete process.env.FACTORY_WRITER_TOKEN;
    else process.env.FACTORY_WRITER_TOKEN = previousWriterToken;
  }
  const grantsFile = join(grantsDirectory, "grants.json");
  await chmod(grantsFile, 0o644);
  await assert.rejects(prepare(request), /grant files must be owner-only/u);
  await chmod(grantsFile, 0o600);
  await assert.rejects(
    prepare({ ...request, sandboxRoots: [root] }),
    /grant storage .* readable by a sandbox/u
  );
  failInit = true;
  await assert.rejects(
    prepare(request),
    (error) =>
      error instanceof Error &&
      /cannot initialize the prepared repository/u.test(error.message) &&
      !error.message.includes(token) &&
      error.cause === undefined
  );
  failInit = false;
  const input = await prepare({ cwd: source, revision });
  assert.equal(fetches, 1);
  assert.ok(input);
  const bare = join(input.directory, "input-0.git");
  assert.equal(git(bare, "rev-parse", "refs/heads/prepared"), pin);
  assert.equal(git(bare, "remote"), "");
  assert.match(
    await readFile(input.gitConfig, "utf8"),
    /insteadOf = https:\/\/github\.com\/fixture\/dependency/u
  );
  assert.doesNotMatch(
    await readFile(input.gitConfig, "utf8"),
    /Authorization|github_pat_/iu
  );
  await input.cleanup();
  await assert.rejects(stat(input.directory), { code: "ENOENT" });

  failFetch = true;
  await assert.rejects(
    prepare({ cwd: source, revision }),
    (error) =>
      error instanceof Error &&
      /cannot fetch the locked commit for fixture\/consumer → fixture\/dependency/u.test(
        error.message
      ) &&
      !error.message.includes(token) &&
      error.cause === undefined
  );
  await rm(join(grantsDirectory, "reader.token"));
  await assert.rejects(
    prepare({ cwd: source, revision }),
    /cannot read the setup credential for fixture\/consumer → fixture\/dependency/u
  );
  await writeFile(
    lockPath,
    lock(`${origin}#${pin}`) + lock(`${origin}#${"0".repeat(40)}`)
  );
  git(source, "commit", "-qam", "record conflicting pins");
  await assert.rejects(
    prepare({ cwd: source, revision: git(source, "rev-parse", "HEAD") }),
    /conflicting locked commits/u
  );
  await writeFile(lockPath, lock(`https://github.com/other/dependency#${pin}`));
  git(source, "commit", "-qam", "change upstream");
  await assert.rejects(
    prepare({ cwd: source, revision: git(source, "rev-parse", "HEAD") }),
    /unapproved upstream or invalid locked commit for fixture\/consumer → fixture\/dependency/u
  );
  git(
    source,
    "remote",
    "set-url",
    "origin",
    "https://github.com/fixture/unrelated"
  );
  assert.equal(await prepare({ cwd: source, revision }), undefined);
  assert.equal(fetches, 2);
});
