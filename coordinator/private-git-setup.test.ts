// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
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
import { testWithSeatbelt as test } from "./test-capabilities.ts";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import { privateGitSetup } from "./private-git-setup.ts";
import { validatePublication } from "./publication-validation.ts";
import { openRecordedSetup, recorder } from "./task-sandboxes-fixtures.mjs";
import { uvFetchDiagnostic } from "./uv-fetch-fixture.ts";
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
  const diagnostic = uvFetchDiagnostic(origin);
  await writeFile(join(source, "uv-stderr.txt"), diagnostic);
  const lock = (url: string) =>
    `[[package]]\nname = "dep"\nsource = { git = "${url}" }\n`;
  const lockPath = join(source, "uv.lock");
  await writeFile(lockPath, lock(`${origin}?rev=main#${pin}`));
  git(source, "add", "uv.lock", "uv-stderr.txt");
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
  const makePrepare = (
    writerToken?: string,
    directory = join(root, "inputs")
  ) =>
    privateGitSetup({
      sourcePath: source,
      directory,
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
          if (failFetch)
            throw new Error(
              `repository access denied: ${token} ${options.env.GIT_CONFIG_VALUE_0}`
            );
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
  const setupCommand = "uv sync --locked --all-groups";
  const open = (execution = recorder()) =>
    openRecordedSetup(
      execution,
      { cwd: source, baseBranch: revision, branch: "factory/test" },
      setupCommand,
      prepare
    );
  const publishSetup = (command = setupCommand) =>
    validatePublication({
      sourcePath: source,
      home: source,
      commit: revision,
      old: null,
      ref: "refs/heads/factory/test",
      destination: "https://github.com/fixture/consumer",
      setupCommands: [command],
      env: {},
      createSetupPreparer: ({ directory }) => makePrepare(undefined, directory),
      git,
    });
  const safeDiagnostic = (message: RegExp) => (error: unknown) => {
    assert.ok(error instanceof Error);
    const encodedToken = Buffer.from(`x-access-token:${token}`).toString(
      "base64"
    );
    assert.ok(
      ![token, encodedToken].some((secret) => error.stack?.includes(secret)) &&
        error.cause === undefined,
      "factory diagnostic must exclude the credential and the raw fetch error"
    );
    return message.test(error.message);
  };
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

  const model = await open();
  t.after(() => model.close());
  const failedFetchCommand = "cat uv-stderr.txt >&2; exit 7";
  await assert.rejects(
    open(recorder({ exec: async () => ({ exitCode: 7, stderr: diagnostic }) })),
    {
      message: `Setup command failed in the model sandbox (exit code 7): ${setupCommand}`,
      setupFailure: {
        command: setupCommand,
        exitCode: 7,
        timedOut: false,
        output: diagnostic,
      },
    }
  );
  await assert.rejects(publishSetup(failedFetchCommand), {
    message: `Setup command failed in the publication validation sandbox (exit code 7): ${failedFetchCommand}\n${diagnostic}`,
  });
  failFetch = true;
  const rejectedFetch = safeDiagnostic(
    /^Factory private Git setup: cannot fetch the locked commit for fixture\/consumer → fixture\/dependency\. Check .* expiry/u
  );
  const rejectedExecution = recorder();
  await assert.rejects(open(rejectedExecution), rejectedFetch);
  assert.equal(
    rejectedExecution.events.some((event) => /^sandbox/u.test(String(event))),
    false
  );
  const unused = () =>
    assert.fail("checks must not run after preparation fails");
  await assert.rejects(model.withChecks(unused), rejectedFetch);
  await assert.rejects(
    model.withBaselineChecks(revision, unused),
    rejectedFetch
  );
  await assert.rejects(publishSetup(), rejectedFetch);

  await rm(join(grantsDirectory, "reader.token"));
  const missingCredential = safeDiagnostic(
    /^Factory private Git setup: cannot read the setup credential for fixture\/consumer → fixture\/dependency$/u
  );
  await assert.rejects(open(), missingCredential);
  await assert.rejects(model.withChecks(unused), missingCredential);
  await assert.rejects(
    model.withBaselineChecks(revision, unused),
    missingCredential
  );
  await assert.rejects(publishSetup(), missingCredential);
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
  const ordinarySetupFailure = async () => {
    const execution = recorder({
      exec: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "uv: failed to fetch Git repository",
      }),
    });
    await assert.rejects(open(execution), (error) => {
      assert.ok(error instanceof Error && "setupFailure" in error);
      assert.equal(
        (error.setupFailure as { output: string }).output,
        "uv: failed to fetch Git repository"
      );
      assert.doesNotMatch(error.message, /Factory private Git setup/u);
      return true;
    });
    assert.ok(execution.events.includes(`exec model ${setupCommand}`));
    await assert.rejects(
      publishSetup(
        "printf 'uv: failed to fetch Git repository\\n' >&2; exit 1"
      ),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /exit code 1/u);
        assert.match(error.message, /\nuv: failed to fetch Git repository/u);
        assert.doesNotMatch(error.message, /Factory private Git setup/u);
        return true;
      }
    );
  };
  await writeFile(grantsFile, JSON.stringify({ "fixture/unrelated": {} }));
  await ordinarySetupFailure();
  await rm(grantsFile);
  await ordinarySetupFailure();
  await assert.rejects(publishSetup(failedFetchCommand), {
    message: `Setup command failed in the publication validation sandbox (exit code 7): ${failedFetchCommand}\nuv could not fetch GitHub repository fixture/dependency. If it is private, check the operator's setup grant configuration.`,
  });
  assert.equal(fetches, 8);
});
