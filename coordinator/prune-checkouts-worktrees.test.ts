/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// `prune --clean-checkouts` over the run's own linked worktrees under `.sandcastle/worktrees/`: what is cleaned, what
// stays in a cleaned one, and that a cleaned one is not read as work. Fixture state directories, temporary git
// repositories and an injected clock only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  assertFiles,
  cleaned,
  clock,
  commitAll,
  factoryRun,
  markerOf,
  oldRun,
  put,
  tracked,
  withFlag,
} from "./prune-checkouts-fixture.ts";
import type { Run } from "./prune-checkouts-fixture.ts";
import {
  addCache,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import { pruneFinishedRun } from "./prune.ts";

// Every file under `.git`, with its bytes.
async function gitDirectory(run: Run) {
  const root = join(run.repository, ".git");
  return Promise.all(
    (await snapshot(root)).map(async (line) => {
      const name = /^(.*) file \d+$/u.exec(line)?.[1];
      return name === undefined
        ? line
        : `${line} ${(await readFile(join(root, name))).toString("base64")}`;
    }),
  );
}

test("the run's worktree is cleaned by its own HEAD; its .git, hooks and ignore files stay and restore it", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await put(run.worktree, "app.ts", "export const app = 3;\n");
    await put(run.worktree, "deep/er/x.ts", "x\n");
    commitAll(run.worktree, "change");
    const roots = [run.repository, run.worktree];
    const before = new Map<string, Buffer>();
    for (const root of roots)
      for (const path of tracked(root))
        before.set(join(root, path), await readFile(join(root, path)));
    const metadata = await gitDirectory(run);
    const result = await cleaned(state);
    for (const path of before.keys())
      assert.equal(await exists(path), false, path);
    assert.equal(await exists(join(run.worktree, "deep")), false);
    for (const kept of [
      ".git",
      ".gitignore",
      ".husky/_/pre-commit",
      ".husky/_/.gitignore",
    ])
      assert.equal(await exists(join(run.worktree, kept)), true, kept);
    // Two tracked files of the main copy and four of the worktree.
    assert.match(result.text, /checkout cleaned: 6 files \(\d+ bytes\)/u);
    assert.deepEqual(await gitDirectory(run), metadata);
    for (const root of roots) git(root, "checkout-index", "-a", "-f");
    for (const [path, contents] of before)
      assert.deepEqual(await readFile(path), contents, path);
  });
});

test("the worktree is cleaned whether or not .git has a commondir file", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await unlink(join(run.repository, ".git", "commondir"));
    await cleaned(state);
    await assertFiles(run.worktree, false, "worktree");
  });
});

test("a worktree on a detached HEAD is cleaned", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    git(run.worktree, "checkout", "-q", "--detach");
    await cleaned(state);
    await assertFiles(run.worktree, false, "worktree");
  });
});

test("edited, staged, untracked and ignored files of a worktree stay", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    for (const name of ["edited.ts", "staged.ts"])
      await put(run.worktree, name, "as committed\n");
    commitAll(run.worktree, "more");
    // The main copy's bytes are not the worktree's: judged by its own HEAD, this is an edit.
    await put(run.worktree, "model.ts", "export const app = 1;\n");
    await put(run.worktree, "edited.ts", "edited\n");
    await put(run.worktree, "staged.ts", "staged\n");
    git(run.worktree, "add", "staged.ts");
    await put(run.worktree, "untracked.txt", "mine\n");
    await put(run.worktree, ".env", "SECRET=1\n");
    await cleaned(state);
    for (const kept of [
      "model.ts",
      "edited.ts",
      "staged.ts",
      "untracked.txt",
      ".env",
    ])
      assert.equal(await exists(join(run.worktree, kept)), true, kept);
    assert.equal(await exists(join(run.worktree, "app.ts")), false);
  });
});

test("build output of a worktree goes by the worktree's own ignore rules", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await put(run.worktree, "App/App.csproj", "<Project/>\n");
    await put(run.worktree, "App/.gitignore", "bin/\n");
    commitAll(run.worktree, "dotnet");
    await put(run.worktree, "App/bin/App.dll", "dll");
    await put(run.worktree, "App/obj/kept.txt", "not ignored\n");
    await cleaned(state);
    assert.equal(await exists(join(run.worktree, "App/bin")), false);
    assert.equal(await exists(join(run.worktree, "App/obj/kept.txt")), true);
    assert.equal(await exists(join(run.worktree, "App/App.csproj")), false);
  });
});

test("a worktree's file edited while the cleaning runs stays", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await withFlag(state, [], {
      removeFile: async (path) => {
        await unlink(path);
        if (await exists(join(run.worktree, "model.ts")))
          await writeFile(join(run.worktree, "model.ts"), "edited\n");
      },
    });
    assert.equal(await exists(join(run.worktree, "model.ts")), true);
  });
});

test("the marker is on disk before a deletion in a worktree, and before one only a worktree has", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    // The main copy has nothing left to delete.
    for (const path of tracked(run.repository))
      await writeFile(join(run.repository, path), "edited\n");
    const marked: boolean[] = [];
    await withFlag(state, [], {
      removeFile: async (path) => {
        assert.ok(path.startsWith(run.worktree), path);
        marked.push(await exists(markerOf(run)));
        await unlink(path);
      },
    });
    assert.ok(marked.length > 0);
    assert.deepEqual([...new Set(marked)], [true]);
  });
});

test("--dry-run counts the main copy and the worktrees together, each byte once, and writes nothing", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const before = await snapshot(state.stateDirectory);
    const without = await prune(state, ["--dry-run"], clock);
    const result = await withFlag(state, ["--dry-run"]);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
    const line = /checkout would clean: (\d+) files \((\d+) bytes\)/u;
    const [, files, bytes] = line.exec(result.text) ?? [];
    const paths = [run.repository, run.worktree].flatMap((root) =>
      tracked(root).map((path) => join(root, path)),
    );
    assert.equal(Number(files), paths.length, result.text);
    let blocks = 0;
    for (const path of paths) blocks += (await lstat(path)).blocks * 512;
    assert.equal(Number(bytes), blocks, result.text);
    const total = /would free about (\d+) bytes/u;
    assert.equal(
      Number(total.exec(result.text)?.[1]),
      Number(total.exec(without.text)?.[1]) + blocks,
    );
    assert.match(result.text, /checkouts: would clean 1, kept 0/u);
  });
});

test("an interrupted cleaning of a worktree is finished by the next prune, emptied folders included", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await put(run.worktree, "zz/last.ts", "last\n");
    commitAll(run.worktree, "last");
    const interrupted = await withFlag(state, [], {
      removeFile: async (path) => {
        await unlink(path);
        if (path.endsWith("last.ts")) process.emit("SIGINT");
      },
    });
    assert.equal(interrupted.exitCode, 1, interrupted.text);
    // Nothing is left to delete but the folder the last file left behind.
    await mkdir(join(run.worktree, "zz"), { recursive: true });
    await cleaned(state);
    assert.equal(await exists(join(run.worktree, "zz")), false);
    await assertFiles(run.worktree, false, "worktree");
  });
});

test("a cleaned worktree is not read as work, by prune with or without the flag or the end of a run", async () => {
  await withPruneState(async (state) => {
    const first = await factoryRun(state);
    await cleaned(state);
    for (const [index, flagged] of [false, true].entries()) {
      const second = await oldRun(state, "t", {
        directory: `t-${index}`,
        archivedAs: `second-${index}`,
        directories: ["node_modules"],
      });
      await put(first.worktree, "node_modules/left.txt", "again\n");
      const cache = await addCache(state, "t");
      const result = flagged
        ? await withFlag(state)
        : await prune(state, [], clock);
      for (const gone of [
        join(first.worktree, "node_modules"),
        join(second.repository, "node_modules"),
        cache,
      ])
        assert.equal(await exists(gone), false, result.text);
    }
    // A later run of the task: its end-of-run cleanup takes the cache unless the cleaned run holds it back.
    const last = await oldRun(state, "t", {
      directory: "t-2",
      archivedAs: "last",
      directories: ["node_modules"],
    });
    const cache = await addCache(state, "t");
    const lines: string[] = [];
    await pruneFinishedRun({
      stateDirectory: state.stateDirectory,
      taskId: "t",
      state: last.record,
      stderr: (line) => lines.push(line),
    });
    assert.deepEqual(lines, []);
    assert.equal(await exists(join(last.repository, "node_modules")), false);
    assert.equal(await exists(cache), false);
  });
});

const WORK: [string, (run: Run) => Promise<unknown>][] = [
  ["an edit", (run) => put(run.worktree, "app.ts", "edited\n")],
  ["an untracked file", (run) => put(run.worktree, "work.txt", "work\n")],
  [
    "a staged change",
    async (run) => {
      await put(run.worktree, "work.txt", "work\n");
      git(run.worktree, "add", "work.txt");
    },
  ],
  [
    "a staged deletion",
    (run) => {
      git(run.worktree, "rm", "-q", "--cached", "app.ts");
      return Promise.resolve();
    },
  ],
];

for (const [name, work] of WORK)
  test(`${name} left in a cleaned worktree still counts as work`, async () => {
    await withPruneState(async (state) => {
      const run = await factoryRun(state);
      await cleaned(state);
      await work(run);
      await put(run.repository, "node_modules/left.txt", "again\n");
      const result = await prune(state, [], clock);
      assert.match(result.text, /skipped: dirty/u);
      assert.equal(
        await exists(join(run.repository, "node_modules")),
        true,
        result.text,
      );
    });
  });

test("a deletion in a worktree cleaning does not touch still counts as work in a cleaned checkout", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const beside = join(run.repository, "beside");
    git(run.repository, "worktree", "add", "-q", "-b", "beside", beside);
    await cleaned(state);
    await unlink(join(beside, "app.ts"));
    await put(run.repository, "node_modules/left.txt", "again\n");
    const result = await prune(state, [], clock);
    assert.match(result.text, /skipped: dirty/u);
  });
});

test("a marker that cannot be written deletes nothing of a worktree", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await chmod(run.runDirectory, 0o500);
    try {
      const result = await withFlag(state);
      assert.equal(result.exitCode, 1, result.text);
      await assertFiles(run.worktree, true, "worktree");
    } finally {
      await chmod(run.runDirectory, 0o700);
    }
  });
});

test("an unstaged deletion in a worktree of a checkout that was never cleaned still counts as work", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await unlink(join(run.worktree, "app.ts"));
    await put(run.repository, "node_modules/left.txt", "again\n");
    const result = await prune(state, [], clock);
    assert.match(result.text, /skipped: dirty/u);
  });
});

test("the main copy takes nothing below .sandcastle/worktrees/, not even a file its own HEAD tracks", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const path = ".sandcastle/worktrees/tracked/x.ts";
    await put(run.repository, path, "x\n");
    git(run.repository, "add", "-f", path);
    git(run.repository, "commit", "-q", "-m", "tracked below the worktrees");
    git(run.repository, "update-ref", "refs/factory/kept", "HEAD");
    await withFlag(state);
    assert.equal(await exists(join(run.repository, path)), true);
    assert.equal(await exists(join(run.repository, "app.ts")), false);
  });
});

test("a .git that is a link is named as the reason", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const moved = join(run.runDirectory, "dot-git");
    await rename(join(run.repository, ".git"), moved);
    await symlink(moved, join(run.repository, ".git"));
    const result = await withFlag(state);
    assert.match(result.text, /checkout kept: its \.git is a link/u);
  });
});
