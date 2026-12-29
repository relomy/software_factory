/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Which linked worktrees `prune --clean-checkouts` acts on: one whose registration matches in both directions, directly
// under `.sandcastle/worktrees/`, reached through no link, at the look and again before each deletion.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { cp, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  admin,
  assertFiles,
  cleaned,
  commitAll,
  factoryRun,
  put,
  secondWorktree,
  tracked,
  withFlag,
} from "./prune-checkouts-fixture.ts";
import type { Run } from "./prune-checkouts-fixture.ts";
import { exists, withPruneState } from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";

test("a worktree that is not directly under .sandcastle/worktrees/ keeps everything", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const paths = ["beside", ".sandcastle/worktrees/nested/deeper"].map(
      (path) => join(run.repository, path),
    );
    for (const [index, path] of paths.entries())
      git(run.repository, "worktree", "add", "-q", "-b", `o${index}`, path);
    await cleaned(state);
    for (const path of paths) await assertFiles(path, true, path);
    await assertFiles(run.worktree, false, "worktree");
  });
});

const BROKEN: [string, (run: Run, second: string) => Promise<unknown>][] = [
  ["no .git file", (_, second) => unlink(join(second, ".git"))],
  [
    "a .git file naming the other worktree's entry",
    (run, second) => writeFile(join(second, ".git"), `gitdir: ${admin(run)}\n`),
  ],
  [
    "a .git file that is a link",
    async (run, second) => {
      const target = join(run.runDirectory, "tmp", "pointer");
      await rename(join(second, ".git"), target);
      await symlink(target, join(second, ".git"));
    },
  ],
  [
    "an entry whose gitdir names the other worktree",
    (run) =>
      writeFile(
        join(admin(run, "second"), "gitdir"),
        `${join(run.worktree, ".git")}\n`,
      ),
  ],
  [
    "an entry whose commondir is elsewhere",
    async (run) => {
      const elsewhere = join(run.runDirectory, "tmp", "git");
      await cp(join(run.repository, ".git"), elsewhere, { recursive: true });
      await writeFile(
        join(admin(run, "second"), "commondir"),
        `${elsewhere}\n`,
      );
    },
  ],
  [
    "an entry outside .git/worktrees",
    async (run, second) => {
      const moved = join(run.repository, ".git", "moved");
      await rename(admin(run, "second"), moved);
      await writeFile(join(moved, "commondir"), "..\n");
      await writeFile(join(second, ".git"), `gitdir: ${moved}\n`);
    },
  ],
  [
    "an entry that is a link",
    async (run) => {
      const moved = join(run.repository, ".git", "moved");
      await rename(admin(run, "second"), moved);
      await symlink(moved, admin(run, "second"));
      await writeFile(
        join(moved, "commondir"),
        `${join(run.repository, ".git")}\n`,
      );
    },
  ],
  [
    "a locked entry",
    (run, second) => {
      git(run.repository, "worktree", "lock", second);
      return Promise.resolve();
    },
  ],
  [
    "a work tree set elsewhere",
    async (run) => {
      git(run.repository, "config", "extensions.worktreeConfig", "true");
      await writeFile(
        join(admin(run, "second"), "config.worktree"),
        `[core]\n\tworktree = ${run.worktree}\n`,
      );
    },
  ],
  [
    "a HEAD git cannot read",
    (run) =>
      writeFile(join(admin(run, "second"), "HEAD"), "ref: refs/heads/none\n"),
  ],
];

for (const [name, breakIt] of BROKEN)
  test(`a worktree with ${name} is kept, and the main copy and the other worktree are cleaned`, async () => {
    await withPruneState(async (state) => {
      const run = await factoryRun(state);
      const second = secondWorktree(run);
      await put(second, "App/App.csproj", "<Project/>\n");
      await put(second, "App/.gitignore", "bin/\n");
      commitAll(second, "dotnet");
      await put(second, "App/bin/App.dll", "dll");
      const paths = [...tracked(second), "App/bin/App.dll"];
      await breakIt(run, second);
      const result = await cleaned(state);
      for (const path of paths)
        assert.equal(await exists(join(second, path)), true, path);
      assert.equal(await exists(join(run.worktree, "app.ts")), false);
      assert.equal(await exists(join(run.repository, "app.ts")), false);
      assert.match(result.text, /checkout worktree kept: .*second: /u);
      if (name === "a work tree set elsewhere")
        assert.match(result.text, /git does not read it as its own/u);
    });
  });

test("a worktrees folder that is a link leads no deletion out", async () => {
  for (const linked of [".sandcastle/worktrees", ".sandcastle"]) {
    await withPruneState(async (state) => {
      const run = await factoryRun(state);
      const outside = join(state.stateDirectory, "outside");
      await rename(join(run.repository, linked), outside);
      await symlink(outside, join(run.repository, linked));
      const result = await cleaned(state);
      assert.match(result.text, /checkout worktree kept: .* is a link/u);
      await assertFiles(run.worktree, true, linked);
      assert.equal(await exists(join(run.repository, "app.ts")), false);
    });
  }
});

test("a worktree that is itself a link leads no deletion out", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const outside = join(state.stateDirectory, "outside");
    await rename(run.worktree, outside);
    await symlink(outside, run.worktree);
    const paths = ["app.ts", "model.ts"];
    const result = await cleaned(state);
    assert.match(result.text, /checkout worktree kept: .*: it is a link/u);
    for (const path of paths)
      assert.equal(await exists(join(outside, path)), true, path);
  });
});

test("a folder of a worktree that is a link keeps what lies behind it", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await put(run.worktree, "deep/x.ts", "x\n");
    commitAll(run.worktree, "deep");
    const outside = join(state.stateDirectory, "outside");
    await rename(join(run.worktree, "deep"), outside);
    await symlink(outside, join(run.worktree, "deep"));
    await cleaned(state);
    assert.equal(await exists(join(outside, "x.ts")), true);
  });
});

// What can change between the look at a worktree and a deletion in it.
const SWAPS: [string, (run: Run, state: PruneState) => Promise<unknown>][] = [
  [
    "its registration no longer matches",
    (run) => writeFile(join(admin(run), "gitdir"), "/nowhere/.git\n"),
  ],
  [
    "its entry names another common directory",
    async (run) => {
      // A copy, so git still reads the worktree.
      const elsewhere = join(run.runDirectory, "tmp", "git");
      await cp(join(run.repository, ".git"), elsewhere, { recursive: true });
      await writeFile(join(admin(run), "commondir"), `${elsewhere}\n`);
    },
  ],
  [
    "the worktrees folder becomes a link",
    async (run, state) => {
      const outside = join(state.stateDirectory, "outside");
      const folder = join(run.repository, ".sandcastle", "worktrees");
      await rename(folder, outside);
      await symlink(outside, folder);
    },
  ],
];

for (const [name, swap] of SWAPS)
  test(`nothing more of a worktree is deleted once ${name}`, async () => {
    await withPruneState(async (state) => {
      const run = await factoryRun(state);
      await put(run.worktree, "App/App.csproj", "<Project/>\n");
      await put(run.worktree, "App/.gitignore", "bin/\n");
      commitAll(run.worktree, "dotnet");
      await put(run.worktree, "App/bin/App.dll", "dll");
      // The main copy goes first: its first deletion is followed by the change.
      let swapped = false;
      const once = async () => {
        if (!swapped) await swap(run, state);
        swapped = true;
      };
      await withFlag(state, [], {
        remove: async (path) => {
          await removeEntry(path);
          await once();
        },
        removeFile: async (path) => {
          await unlink(path);
          await once();
        },
      });
      for (const path of ["app.ts", "model.ts", "App/bin/App.dll"])
        assert.equal(await exists(join(run.worktree, path)), true, path);
    });
  });

test("a folder emptied in a worktree stays once its registration no longer matches", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await put(run.worktree, "zz/last.ts", "last\n");
    commitAll(run.worktree, "last");
    await withFlag(state, [], {
      removeFile: async (path) => {
        await unlink(path);
        if (path.endsWith("last.ts"))
          await writeFile(join(admin(run), "gitdir"), "/nowhere/.git\n");
      },
    });
    assert.equal(await exists(join(run.worktree, "zz")), true);
  });
});
