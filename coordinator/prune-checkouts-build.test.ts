/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Which .NET `bin` and `obj` folders `prune --clean-checkouts` removes, and that each folder and file is judged again
// just before it goes. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { file, oldRun, withFlag, write } from "./prune-checkouts-fixture.ts";
import { exists, withPruneState } from "./prune-fixture.ts";
import type { RunFixture } from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";

// A .NET project with ignored output beside it, in the project folder and in a folder of its own.
async function dotnet(run: RunFixture) {
  await write(run, ".git/info/exclude", "bin/\nobj/\nnode_modules/\n");
  await write(run, "App/App.csproj", "<Project/>\n");
  await write(run, "App/bin/Debug/App.dll", "dll");
  await write(run, "App/obj/x.cache", "obj");
}

test("ignored bin and obj beside a project file go, with the project and the emptied folders", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await dotnet(run);
    git(run.repository, "add", "App/App.csproj");
    git(run.repository, "commit", "-q", "-m", "app");
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "App")), false, result.text);
    assert.match(result.text, /checkout cleaned: 5 files/u);
  });
});

for (const [name, arrange, kept] of [
  [
    "no project file beside it",
    async (run: RunFixture) => unlink(file(run, "App/App.csproj")),
    "App/bin/Debug/App.dll",
  ],
  [
    "not ignored",
    async (run: RunFixture) => write(run, ".git/info/exclude", "obj/\n"),
    "App/bin/Debug/App.dll",
  ],
  [
    "a file the index tracks",
    async (run: RunFixture) => {
      git(run.repository, "add", "-f", "App/bin/Debug/App.dll");
    },
    "App/bin/Debug/App.dll",
  ],
  [
    "a file only HEAD tracks",
    async (run: RunFixture) => {
      git(run.repository, "add", "-f", "App/bin/Debug/App.dll");
      git(run.repository, "commit", "-q", "-m", "dll");
      git(run.repository, "rm", "-q", "--cached", "App/bin/Debug/App.dll");
      await write(run, "App/bin/Debug/App.dll", "edited since");
    },
    "App/bin/Debug/App.dll",
  ],
  [
    "a repository inside",
    async (run: RunFixture) => {
      git(file(run, "App/bin/Debug"), "init", "-q");
    },
    "App/bin/Debug/App.dll",
  ],
  [
    "a bare repository inside",
    async (run: RunFixture) => {
      git(run.repository, "init", "-q", "--bare", "App/bin/Debug/mirror.git");
    },
    "App/bin/Debug/mirror.git/HEAD",
  ],
  [
    "a bare repository as itself",
    async (run: RunFixture) => {
      git(run.repository, "init", "-q", "--bare", "App/bin");
    },
    "App/bin/HEAD",
  ],
  [
    "a .env file inside",
    async (run: RunFixture) => write(run, "App/bin/Debug/.env", "KEY=1\n"),
    "App/bin/Debug/.env",
  ],
  [
    "a .env.local file inside, in capitals",
    async (run: RunFixture) => write(run, "App/bin/.ENV.local", "KEY=1\n"),
    "App/bin/.ENV.local",
  ],
  [
    "a folder inside that cannot be read",
    async (run: RunFixture) => chmod(file(run, "App/bin/Debug"), 0o000),
    "App/bin/Debug",
  ],
] as const)
  test(`bin with ${name} stays`, async () => {
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t");
      await dotnet(run);
      await arrange(run);
      try {
        const result = await withFlag(state);
        assert.equal(await exists(file(run, kept)), true, result.text);
        assert.equal(await exists(file(run, "README.md")), false, result.text);
      } finally {
        await chmod(file(run, "App/bin/Debug"), 0o700).catch(() => {});
      }
    });
  });

test("bin with a file only HEAD tracks, spelled in another Unicode form, stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const composed = "Caf\u00e9";
    const decomposed = "Cafe\u0301";
    await write(run, ".git/info/exclude", "bin/\n");
    await write(run, `${decomposed}/App.csproj`, "<Project/>\n");
    await write(run, `${decomposed}/bin/App.dll`, "dll");
    const oid = git(
      run.repository,
      "hash-object",
      "-w",
      `${decomposed}/bin/App.dll`,
    );
    const entry = `100644,${oid},${composed}/bin/App.dll`;
    git(run.repository, "update-index", "--add", "--cacheinfo", entry);
    git(run.repository, "commit", "-q", "-m", "dll");
    git(run.repository, "rm", "-q", "-r", "--cached", composed);
    // Git would otherwise recompose the name it is asked about.
    git(run.repository, "config", "core.precomposeunicode", "false");
    const result = await withFlag(state);
    assert.equal(
      await exists(file(run, `${decomposed}/bin/App.dll`)),
      true,
      result.text,
    );
    assert.equal(await exists(file(run, "README.md")), false, result.text);
  });
});

test("a bin that is a link stays, and so does one inside a dependency folder", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await dotnet(run);
    const outside = join(state.stateDirectory, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "k");
    await rm(file(run, "App/bin"), { recursive: true });
    await symlink(outside, file(run, "App/bin"));
    // The dependency folder is not ignored, so the dependency rule leaves it too.
    await write(run, ".git/info/exclude", "bin\nobj/\n");
    await write(run, "node_modules/p/p.csproj", "<Project/>\n");
    await write(run, "node_modules/p/bin/x", "x");
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "App/bin")), true, result.text);
    assert.equal(await exists(join(outside, "keep")), true);
    assert.equal(await exists(file(run, "node_modules/p/bin/x")), true);
  });
});

test("a failed build folder removal leaves the tracked files for the next prune", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await dotnet(run);
    const failed = await withFlag(state, [], {
      remove: async () => {
        throw new Error("busy");
      },
    });
    assert.equal(failed.exitCode, 1);
    assert.equal(await exists(file(run, "README.md")), true, failed.text);
    assert.match(failed.text, /failed: .*bin: busy/u);
    await withFlag(state);
    assert.equal(await exists(file(run, "App/bin")), false);
    assert.equal(await exists(file(run, "README.md")), false);
  });
});

test("each build folder and file is judged again just before it is deleted", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      tracked: {
        "a.ts": "a\n",
        "b.ts": "b\n",
        "c/c.ts": "c\n",
        "d.ts": "d\n",
        "README.md": "r\n",
      },
    });
    await dotnet(run);
    const outside = join(state.stateDirectory, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "c.ts"), "c\n");
    const result = await withFlag(state, [], {
      // The first folder to go is `App/bin`: a repository appears in `App/obj` meanwhile.
      remove: async (path) => {
        await removeEntry(path);
        if (path.endsWith("bin")) git(file(run, "App/obj"), "init", "-q");
      },
      removeFile: async (path) => {
        await unlink(path);
        if (path.endsWith("a.ts")) {
          await write(run, "b.ts", "B\n");
          await rm(file(run, "c"), { recursive: true });
          await symlink(outside, file(run, "c"));
          await chmod(file(run, "d.ts"), 0o755);
        }
      },
    });
    for (const kept of ["App/obj/x.cache", "b.ts", "d.ts"])
      assert.equal(await exists(file(run, kept)), true, result.text);
    assert.equal(await exists(join(outside, "c.ts")), true, result.text);
    assert.equal(await exists(file(run, "README.md")), false, result.text);
    // Only what went is reported: `App.dll`, `a.ts` and `README.md`.
    assert.match(
      result.text,
      /checkout cleaned: 3 files \(\d+ bytes\) deleted/u,
    );
  });
});

test("bin with a link only HEAD tracks stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await dotnet(run);
    await symlink("App.dll", file(run, "App/bin/Debug/latest"));
    git(run.repository, "add", "-f", "App/bin/Debug/latest");
    git(run.repository, "commit", "-q", "-m", "link");
    git(run.repository, "rm", "-q", "--cached", "App/bin/Debug/latest");
    const result = await withFlag(state);
    assert.equal(
      await exists(file(run, "App/bin/Debug/App.dll")),
      true,
      result.text,
    );
  });
});

test("build output inside a nested repository stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await write(run, ".git/info/exclude", "bin/\n");
    await write(run, "vendor/App.csproj", "<Project/>\n");
    await write(run, "vendor/bin/App.dll", "dll");
    git(file(run, "vendor"), "init", "-q");
    const result = await withFlag(state);
    assert.equal(
      await exists(file(run, "vendor/bin/App.dll")),
      true,
      result.text,
    );
    assert.equal(await exists(file(run, "README.md")), false, result.text);
  });
});

test("a build folder that became a link while another was removed stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await dotnet(run);
    // A pattern without a trailing slash also ignores a link of that name.
    await write(run, ".git/info/exclude", "bin\nobj\n");
    const outside = join(state.stateDirectory, "outside");
    await mkdir(outside);
    const result = await withFlag(state, [], {
      remove: async (path) => {
        await removeEntry(path);
        if (!path.endsWith("bin")) return;
        await rm(file(run, "App/obj"), { recursive: true });
        await symlink(outside, file(run, "App/obj"));
      },
    });
    assert.equal(await exists(file(run, "App/obj")), true, result.text);
    assert.equal(await exists(outside), true, result.text);
  });
});

test("a dependency folder inside build output is counted once", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await dotnet(run);
    // Nothing untracked, so the dependency rule takes its folder.
    await write(
      run,
      ".git/info/exclude",
      "bin/\nobj/\nnode_modules/\n*.csproj\n",
    );
    const megabyte = 1024 * 1024;
    await write(run, "App/bin/node_modules/p/big", "x".repeat(megabyte));
    const result = await withFlag(state, ["--dry-run"]);
    const total = /would free about (\d+) bytes/u.exec(result.text)?.[1];
    assert.ok(Number(total) >= megabyte, result.text);
    assert.ok(Number(total) < 1.5 * megabyte, result.text);
  });
});
