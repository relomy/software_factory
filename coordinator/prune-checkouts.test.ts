/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// `prune --clean-checkouts`: which runs are cleaned, what is reported, and that `.git` and everything Git does not
// already hold stays. What keeps a single file or folder is in `prune-checkouts-files.test.ts`. Fixture state
// directories, temporary git repositories and an injected clock only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  clock,
  factoryRun,
  file,
  FLAG,
  markerOf,
  OLD,
  oldRun,
  withFlag,
  write,
  YOUNG,
} from "./prune-checkouts-fixture.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";
import { pruneFinishedRun } from "./prune.ts";

// The bytes of every file under `.git`, so a change to a ref, stash, reflog, worktree entry, index or object shows.
async function gitDirectory(repository: string) {
  const root = join(repository, ".git");
  const lines = await snapshot(root);
  return Promise.all(
    lines.map(async (line) => {
      const name = /^(.*) file \d+$/u.exec(line)?.[1];
      return name === undefined
        ? line
        : `${line} ${(await readFile(join(root, name))).toString("base64")}`;
    }),
  );
}

test("tracked files the repository holds go; .git is untouched and restores them byte for byte", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      worktree: true,
      tracked: {
        "src/deep/er/app.ts": "export const app = 1;\n",
        "bin.sh": "#!/bin/sh\n",
        "blob.bin": "\u0000\u0001\r\n\u0000",
      },
    });
    await chmod(file(run, "bin.sh"), 0o755);
    git(run.repository, "add", "bin.sh");
    git(run.repository, "commit", "-q", "-m", "exec");
    await write(run, "README.md", "stashed\n");
    git(run.repository, "add", "README.md");
    git(run.repository, "stash", "-q");
    git(run.repository, "branch", "local-only");
    const paths = git(run.repository, "ls-tree", "-r", "--name-only", "HEAD")
      .split("\n")
      .filter((path) => path !== ".gitignore");
    const before = await Promise.all(
      paths.map((path) => readFile(file(run, path))),
    );
    const metadata = await gitDirectory(run.repository);
    const result = await withFlag(state);
    assert.equal(result.exitCode, 0, result.errorText);
    for (const path of paths)
      assert.equal(await exists(file(run, path)), false, path);
    // Folders left empty go; the checkout itself and its ignore file stay. The run's worktree is cleaned too.
    assert.equal(await exists(file(run, "src")), false);
    assert.equal(await exists(file(run, ".gitignore")), true);
    assert.ok(run.worktree);
    assert.equal(
      await exists(join(run.worktree, "src", "deep", "er", "app.ts")),
      false,
    );
    assert.deepEqual(await gitDirectory(run.repository), metadata);
    assert.match(result.text, /checkout cleaned: 6 files \(\d+ bytes\)/u);
    assert.match(result.text, /checkouts: cleaned 1, kept 0, failed 0/u);
    git(run.repository, "checkout-index", "-a", "-f");
    for (const [index, path] of paths.entries())
      assert.deepEqual(await readFile(file(run, path)), before[index], path);
  });
});

test("the checkout the factory's own setup makes is cleaned; its hooks and ignore files stay", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const result = await withFlag(state);
    assert.equal(result.exitCode, 0, result.errorText);
    assert.equal(
      await exists(join(run.repository, "app.ts")),
      false,
      result.text,
    );
    assert.equal(
      await exists(join(run.repository, ".husky", "pre-commit")),
      false,
    );
    for (const kept of [
      ".husky/_/pre-commit",
      ".husky/_/.gitignore",
      ".sandcastle/.gitignore",
      ".git/factory-owner.json",
    ])
      assert.equal(await exists(join(run.repository, kept)), true, kept);
    assert.match(result.text, /checkout cleaned: /u);
  });
});

test("without the flag a checkout is not touched and nothing is said of it", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    const result = await prune(state, [], clock);
    assert.equal(await exists(file(run, "src/app.ts")), true);
    assert.equal(await exists(markerOf(run)), false);
    assert.doesNotMatch(result.text, /checkout/u);
  });
});

test("the flag is taken once", async () => {
  await withPruneState(async (state) => {
    const result = await prune(state, [FLAG, FLAG], clock);
    assert.equal(result.exitCode, 2);
  });
});

test("--dry-run counts files and bytes to delete and files left, one byte total, and writes nothing", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    // Ignored, so the run's dependency directories are not held back as for uncommitted work.
    await write(run, ".git/info/exclude", "notes.txt\n");
    await write(run, "notes.txt", "mine\n");
    const before = await snapshot(state.stateDirectory);
    const without = await prune(state, ["--dry-run"], clock);
    const result = await withFlag(state, ["--dry-run"]);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
    // src/app.ts and README.md go; .gitignore and notes.txt are left, and node_modules is the dependency rule's.
    const line = /checkout would clean: 2 files \((\d+) bytes\), 2 files left/u;
    const [, checkoutBytes] = line.exec(result.text) ?? [];
    assert.ok(Number(checkoutBytes) > 0, result.text);
    const total = /would free about (\d+) bytes/u;
    assert.equal(
      Number(total.exec(result.text)?.[1]),
      Number(total.exec(without.text)?.[1]) + Number(checkoutBytes),
      result.text,
    );
    assert.match(result.text, /dependency directories, cache and checkout/u);
    assert.doesNotMatch(without.text, /checkout/u);
    assert.match(result.text, /checkouts: would clean 1, kept 0/u);
    assert.doesNotMatch(
      result.text,
      /checkouts: .*bytes/u,
      "one byte total only",
    );
  });
});

test("runs that did not succeed, young runs and folders without a record keep their files", async () => {
  await withPruneState(async (state) => {
    const failed = await oldRun(state, "failed", { status: "failed" });
    const young = await oldRun(state, "young", {
      record: { finishedAt: YOUNG },
    });
    const conflicting = await oldRun(state, "cleanup", {
      record: { finishedAt: OLD, cleanupError: "left" },
    });
    const stray = join(state.stateDirectory, "runtime", "stray", "repository");
    await mkdir(stray, { recursive: true });
    await writeFile(join(stray, "app.ts"), "x\n");
    const result = await withFlag(state);
    for (const run of [failed, young, conflicting])
      assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.equal(await exists(join(stray, "app.ts")), true);
    assert.match(
      result.text,
      /checkout kept: the run did not end successfully/u,
    );
    assert.match(
      result.text,
      /checkout kept: the run ended 5 days ago or less/u,
    );
  });
});

test("a task with a record that cannot be read keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { archivedAs: "first" });
    await writeFile(join(state.stateDirectory, "t.json"), '{"taskId": "t"');
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.match(result.text, /checkout kept: .*a record of t cannot be read/u);
  });
});

test("a running record of the task keeps the checkout of its earlier run", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { archivedAs: "first" });
    await addRun(state, { task: "t", directory: "t-2", status: "running" });
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.match(result.text, /checkout kept: .*a record is running/u);
  });
});

test("a run that turns active after selection keeps its checkout", async () => {
  await withPruneState(async (state) => {
    const first = await oldRun(state, "a");
    const second = await oldRun(state, "b");
    const result = await withFlag(state, [], {
      // The first deletion of run `a` is followed by a new running record of task `b`.
      removeFile: async (path) => {
        await unlink(path);
        await writeFile(
          second.recordPath,
          JSON.stringify({ ...second.record, status: "running" }),
        );
      },
    });
    assert.equal(
      await exists(file(first, "README.md")),
      false,
      result.errorText,
    );
    assert.equal(await exists(file(second, "README.md")), true, result.text);
    assert.equal(await exists(markerOf(second)), false);
    assert.match(result.text, /checkout kept: .*running/u);
  });
});

test("a record that names another folder of the run directory keeps the checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const other = await oldRun(state, "u", { directory: "u" });
    await writeFile(
      other.recordPath,
      JSON.stringify({
        ...other.record,
        runRepository: {
          status: "initialized",
          repositoryPath: join(run.runDirectory, "elsewhere"),
          currentHead: run.head,
        },
      }),
    );
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.match(
      result.text,
      /checkout kept: .*names another repository folder/u,
    );
  });
});

test("the marker is on disk before the first deletion, outside repository/", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    await write(run, "App/App.csproj", "<Project/>\n");
    await write(run, "App/bin/App.dll", "dll");
    await write(run, ".git/info/exclude", "bin/\n");
    const marked: boolean[] = [];
    await withFlag(state, [], {
      remove: async (path) => {
        marked.push(await exists(markerOf(run)));
        await removeEntry(path);
      },
      removeFile: async (path) => {
        marked.push(await exists(markerOf(run)));
        await unlink(path);
      },
    });
    assert.ok(marked.length > 2);
    assert.deepEqual([...new Set(marked)], [true]);
  });
});

test("a marker that cannot be written deletes nothing", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    await chmod(run.runDirectory, 0o500);
    try {
      const result = await withFlag(state);
      assert.equal(result.exitCode, 1, result.text);
      assert.equal(await exists(file(run, "README.md")), true);
      assert.match(result.text, /checkout cleaning failed: /u);
    } finally {
      await chmod(run.runDirectory, 0o700);
    }
  });
});

test("a failed deletion is reported, and the next prune finishes the cleaning", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    const failed = await withFlag(state, [], {
      removeFile: async (path) => {
        if (path.endsWith("app.ts")) throw new Error("disk says no");
        await unlink(path);
      },
    });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.text, /checkout partly cleaned: 1 files/u);
    assert.match(failed.text, /failed: .*app\.ts: disk says no/u);
    assert.match(failed.text, /checkouts: cleaned 0, kept 0, failed 1/u);
    assert.equal(await exists(file(run, "src/app.ts")), true);
    const again = await withFlag(state);
    assert.equal(again.exitCode, 0, again.errorText);
    assert.equal(await exists(file(run, "src")), false, again.text);
  });
});

test("an interrupted cleaning stops after the current file and is finished by the next prune", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    const interrupted = await withFlag(state, [], {
      removeFile: async (path) => {
        await unlink(path);
        process.emit("SIGINT");
      },
    });
    assert.equal(interrupted.exitCode, 1);
    assert.match(interrupted.text, /checkout partly cleaned: 1 files/u);
    assert.equal(await exists(file(run, "src/app.ts")), true);
    assert.equal(await exists(markerOf(run)), true);
    const again = await withFlag(state);
    assert.equal(again.exitCode, 0, again.errorText);
    assert.equal(await exists(file(run, "src")), false, again.text);
    const third = await withFlag(state);
    assert.match(third.text, /checkouts: cleaned 0, kept 0, failed 0/u);
    assert.match(third.text, /nothing to delete 1/u);
  });
});

test("a cleaned checkout holds back neither its task's cache nor its other runs, with or without the flag", async () => {
  await withPruneState(async (state) => {
    const first = await oldRun(state, "t", { archivedAs: "first" });
    await withFlag(state);
    assert.equal(await exists(markerOf(first)), true);
    for (const flagged of [false, true]) {
      const second = await oldRun(state, "t", {
        directory: `t-${flagged}`,
        directories: ["node_modules"],
      });
      await write(first, "node_modules/left.txt", "again\n");
      const cache = await addCache(state, "t");
      const result = flagged
        ? await withFlag(state)
        : await prune(state, [], clock);
      for (const gone of [
        file(first, "node_modules"),
        file(second, "node_modules"),
        cache,
      ])
        assert.equal(await exists(gone), false, result.text);
    }
  });
});

test("the end-of-run cleanup treats a task's cleaned checkout as normal, and cleans none", async () => {
  await withPruneState(async (state) => {
    const first = await oldRun(state, "t", { archivedAs: "first" });
    await withFlag(state);
    const second = await oldRun(state, "t", {
      directory: "t-2",
      directories: ["node_modules"],
    });
    const cache = await addCache(state, "t");
    const lines: string[] = [];
    await pruneFinishedRun({
      stateDirectory: state.stateDirectory,
      taskId: "t",
      state: second.record,
      stderr: (line) => lines.push(line),
    });
    assert.deepEqual(lines, []);
    assert.equal(await exists(file(second, "node_modules")), false);
    assert.equal(await exists(cache), false);
    assert.equal(await exists(file(second, "README.md")), true);
    assert.equal(await exists(markerOf(second)), false);
    assert.equal(await exists(markerOf(first)), true);
  });
});

test("another worktree of a cleaned checkout is still judged by git status", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { worktree: true });
    await withFlag(state);
    assert.ok(run.worktree);
    await writeFile(join(run.worktree, "work.txt"), "work\n");
    await write(run, "node_modules/left.txt", "again\n");
    const result = await prune(state, [], clock);
    assert.equal(
      await exists(file(run, "node_modules")),
      true,
      "dirty worktree",
    );
    assert.match(result.text, /skipped: dirty/u);
  });
});
