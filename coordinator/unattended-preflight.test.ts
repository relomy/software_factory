// Unattended preflight: refusals before any GitHub access (credential files, duplicate options, read roots,
// ambient authorization, inherited git configuration) and the stop after an initial read or identity rejection.
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { writeFile, chmod, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writerAccess } from "./writer-access.mjs";
import { createGitPublisher } from "./publication.ts";
import { fixture, unattendedWriterAccess } from "./unattended-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

test("unattended refuses a missing credential before initial issue access", async () => {
  let calls = 0;
  await assert.rejects(
    main(["run", "--issue", "1", "--repo", ".", "--unattended"], {
      fetchIssue: async () => {
        calls++;
      },
      createWriters: async () => {
        calls++;
        throw new Error("unexpected GitHub access");
      },
    }),
    /--writer-token-file/
  );
  assert.equal(calls, 0);
});

test("duplicate sandbox path options refuse before any GitHub access", () =>
  fixture(async ({ args, root }) => {
    for (const flag of ["--repo", "--state-dir", "--codex-home"]) {
      let calls = 0;
      const argv = [...args];
      if (!argv.includes(flag)) argv.push(flag, join(root, "unused"));
      argv.push(flag, root);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        main(argv, {
          gh: async () => {
            calls++;
            throw new Error("unexpected GitHub access");
          },
        }),
        /Duplicate/
      );
      assert.equal(calls, 0);
    }
  }));

test("writer files under sandbox toolchain read roots refuse before GitHub access", () =>
  fixture(async ({ args, root }) => {
    const file = join(root, "toolchain-writer");
    await writeFile(file, "synthetic-writer-canary\n", { mode: 0o600 });
    const localArgs = args.map((arg) =>
      arg === args[args.indexOf("--writer-token-file") + 1] ? file : arg
    );
    const previous = process.env.PATH;
    process.env.PATH = `${root}:${previous}`;
    let calls = 0;
    try {
      await assert.rejects(
        main(localArgs, {
          gh: async () => {
            calls++;
            throw new Error("unexpected GitHub access");
          },
        }),
        /sandbox.*read/i
      );
      assert.equal(calls, 0);
    } finally {
      process.env.PATH = previous;
    }
  }));

test(
  "owner-only writer files in a system read root refuse before GitHub access",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    // Homebrew's prefix is a same-user writable system read root on the acceptance host.
    // Other hosts still exercise dynamically discovered toolchain roots above.
    const { access } = await import("node:fs/promises");
    try {
      await access("/opt/homebrew", 2);
    } catch {
      t.skip("no writable Homebrew system read fixture location");
      return;
    }
    await fixture(
      async ({ args }) => {
        let calls = 0;
        await assert.rejects(
          main(args, {
            gh: async () => {
              calls++;
              throw new Error("unexpected access");
            },
          }),
          /sandbox.*read/i
        );
        assert.equal(calls, 0);
      },
      tmpdir(),
      "/opt/homebrew"
    );
  }
);

test("URL-specific ambient authorization refuses before initial GitHub access", () =>
  fixture(async ({ args, repo }) => {
    git(
      repo,
      "config",
      "http.https://github.com/example/.extraHeader",
      "Authorization: synthetic-ambient"
    );
    let calls = 0;
    await assert.rejects(
      main(args, {
        gh: async () => {
          calls++;
          throw new Error("unexpected access");
        },
      }),
      /URL-specific/
    );
    assert.equal(calls, 0);
  }));

for (const key of [
  "url.ssh://git@example.invalid/.insteadOf",
  "url.ssh://git@example.invalid/.pushInsteadOf",
  "http.cookieFile",
  "http.https://github.com/.cookieFile",
  "http.https://github.com/example/.followRedirects",
])
  test(`unattended refuses inherited ${key} before GitHub and at transport`, () =>
    fixture(async ({ args, repo, state }) => {
      const session = await unattendedWriterAccess(args, {
        gh: async () => {
          throw new Error("unexpected GitHub call");
        },
        stateDirectory: state,
      });
      git(repo, "config", key, "synthetic-conflict");
      let calls = 0;
      await assert.rejects(
        writerAccess(args, {
          gh: async () => {
            calls++;
            throw new Error("unexpected GitHub access");
          },
          stateDirectory: state,
        }),
        /rewrites, cookies or redirects/
      );
      assert.equal(calls, 0);
      const publisher = createGitPublisher({
        repositoryPath: repo,
        access: session.access,
      });
      await assert.rejects(
        publisher.remoteBranchSha({ branch: "factory/test" }),
        /rewrites, cookies or redirects/
      );
      await assert.rejects(session.gh(["api", "user"]), /stopped/);
    }));

test("GIT_CONFIG cannot hide repository authentication from unattended preflight", () =>
  fixture(async ({ args, state }) => {
    const previous = process.env.GIT_CONFIG;
    process.env.GIT_CONFIG = "/dev/null";
    let calls = 0;
    try {
      await assert.rejects(
        writerAccess(args, {
          gh: async () => {
            calls++;
            throw new Error("unexpected GitHub access");
          },
          stateDirectory: state,
        }),
        /inherited GIT_CONFIG/
      );
      assert.equal(calls, 0);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG;
      else process.env.GIT_CONFIG = previous;
    }
  }));

test("invalid token files cause zero GitHub accesses for all execution commands", () =>
  fixture(async ({ root, file, args }) => {
    const absent = join(root, "absent");
    const link = join(root, "link");
    await symlink(file, link);
    const directory = join(root, "directory");
    await mkdir(directory, { mode: 0o700 });
    for (const [path, contents, mode] of [
      [absent],
      [link],
      [directory],
      [file, "", 0o600],
      [file, "a b", 0o600],
      [file, "test", 0o644],
      [file, "test", 0o000],
    ] satisfies [string, string?, number?][]) {
      if (contents !== undefined) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await writeFile(file, contents);
        assert.ok(mode !== undefined);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await chmod(file, mode);
      }
      for (const command of ["run", "explore", "review"]) {
        let calls = 0;
        const argv = [...args];
        argv[0] = command;
        argv[argv.indexOf("--writer-token-file") + 1] = path;
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        await assert.rejects(
          main(argv, {
            gh: async () => {
              calls++;
              throw new Error("must not call");
            },
          })
        );
        assert.equal(calls, 0);
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await chmod(file, 0o600);
    }
  }));

test("initial read and identity rejection stop before any further GitHub access", () =>
  fixture(async ({ args }) => {
    for (const rejectAt of [1, 2]) {
      let calls = 0;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(
        main(args, {
          gh: async (_args, options) => {
            assert.ok(options?.env);
            assert.equal(options.env.GH_TOKEN, "synthetic-writer-canary");
            assert.equal(options.env.GITHUB_TOKEN, "");
            if (++calls === rejectAt)
              throw new Error("rejected synthetic-writer-canary");
            return JSON.stringify({
              title: "Fixture",
              body: "Work",
              comments: [],
            });
          },
        }),
        /GitHub access failed/
      );
      assert.equal(calls, rejectAt);
    }
  }));
