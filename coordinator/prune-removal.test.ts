/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// What `prune` removes and reports for a selected run: the exact remove-list, the keep-list, the two byte figures and a
// failing removal. Fixture state directories only: no network, model or real state directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addCache,
  addRun,
  exists,
  linkOutside,
  prune,
  snapshot,
  withPruneState,
} from "./prune-fixture.ts";

test("a dry run prints each path and the run line, removes nothing and labels allocated bytes an upper bound", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "alpha" });
    const cache = await addCache(state, "alpha");
    const before = await snapshot(state.stateDirectory);
    const result = await prune(state, ["--dry-run"]);
    assert.equal(result.exitCode, 0);
    assert.match(
      result.text,
      new RegExp(`${run.runDirectory} would prune`, "u"),
    );
    for (const path of [
      join(run.repository, "node_modules"),
      join(run.repository, ".venv"),
      cache,
    ])
      assert.ok(result.out.includes(`  ${path}`), result.text);
    assert.match(result.text, /runs: total 1, would prune 1/u);
    assert.match(result.text, /upper bound/u);
    assert.deepEqual(await snapshot(state.stateDirectory), before);
  }));

test("a real run reports the free-space difference, not the dry-run estimate", () =>
  withPruneState(async (state) => {
    await addRun(state, { task: "alpha" });
    await addCache(state, "alpha");
    const dry = await prune(state, ["--dry-run"]);
    const estimate = /at most (\d+) bytes/u.exec(dry.text)?.[1];
    assert.ok(estimate);
    const free = [1_000_000, 1_777_000];
    const result = await prune(state, [], {
      statfs: async () => ({ bavail: free.shift()!, bsize: 1 }),
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.text, /freed 777000 bytes/u);
    assert.match(result.text, /measured/u);
    assert.match(result.text, new RegExp(`dry-run estimate ${estimate}`, "u"));
  }));

test("removes the six names in the repository and a worktree, keeps tracked and unlisted directories, unlinks a symlink", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "alpha",
      worktree: true,
      directories: [],
      tracked: { "dist/app.js": "tracked\n" },
    });
    const outside = await mkdtemp(join(tmpdir(), "factory-prune-outside-"));
    try {
      await writeFile(join(outside, "keep.txt"), "keep\n");
      for (const root of [run.repository, run.worktree!])
        for (const name of [
          "node_modules",
          ".venv",
          "__pycache__",
          "dist",
          ".pytest_cache",
          ".ruff_cache",
        ])
          if (name !== "dist" || root === run.repository) {
            await mkdir(join(root, name), { recursive: true });
            await writeFile(join(root, name, "f"), "x");
          }
      await rm(join(run.repository, "node_modules"), { recursive: true });
      await linkOutside(join(run.repository, "node_modules"), outside);
      await mkdir(join(run.repository, "build"));
      await writeFile(
        join(run.repository, ".git", "info", "exclude"),
        "build\ndist\n.sandcastle/\n",
        { flag: "a" },
      );
      const result = await prune(state);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      for (const name of [
        "__pycache__",
        ".venv",
        ".pytest_cache",
        ".ruff_cache",
        "node_modules",
      ])
        for (const root of [run.repository, run.worktree!])
          assert.equal(
            await exists(join(root, name)),
            false,
            `${root}/${name}`,
          );
      assert.equal(await exists(join(run.repository, "dist", "app.js")), true);
      assert.equal(await exists(join(run.repository, "build")), true);
      assert.equal(await exists(join(outside, "keep.txt")), true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }));

test("walks into a kept tracked dist/ and removes the ignored dependency directories inside it", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "alpha",
      directories: [],
      tracked: { "pkg/dist/index.js": "tracked\n" },
    });
    await writeFile(join(run.repository, ".git", "info", "exclude"), "dist\n", {
      flag: "a",
    });
    const nested = join(run.repository, "pkg", "dist", "__pycache__");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "a.pyc"), "x");
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(await exists(nested), false);
    assert.equal(
      await exists(join(run.repository, "pkg", "dist", "index.js")),
      true,
    );
  }));

test("a real run removes only the remove-list: the tree otherwise stays identical", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "alpha",
      tracked: { "src/a.ts": "a\n" },
    });
    const cache = await addCache(state, "alpha");
    await addCache(state, "unrelated");
    for (const keep of [
      "explore-evidence",
      "explore-drafts",
      "tmp",
      "xdg-runtime",
    ]) {
      await mkdir(join(run.runDirectory, keep));
      await writeFile(join(run.runDirectory, keep, "f"), "keep\n");
    }
    await mkdir(join(state.stateDirectory, "diagnostics", "alpha"), {
      recursive: true,
    });
    await writeFile(
      join(state.stateDirectory, "diagnostics", "alpha", "d.json"),
      "{}",
    );
    await mkdir(join(state.stateDirectory, "archive", "alpha"), {
      recursive: true,
    });
    const before = await snapshot(state.stateDirectory);
    const removed = [
      join(run.repository, "node_modules"),
      join(run.repository, ".venv"),
      cache,
    ].map((path) => path.slice(state.stateDirectory.length + 1));
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    const after = await snapshot(state.stateDirectory);
    assert.deepEqual(
      before.filter((line) => !after.includes(line)),
      before.filter((line) =>
        removed.some(
          (path) =>
            line === path ||
            line.startsWith(`${path}/`) ||
            line.startsWith(`${path} `),
        ),
      ),
    );
    assert.deepEqual(
      after.filter((line) => !before.includes(line)),
      [],
    );
  }));

test("a removal that fails is reported with its path, other runs still prune, and the exit code is non-zero", () =>
  withPruneState(async (state) => {
    const bad = await addRun(state, { task: "alpha" });
    const good = await addRun(state, { task: "beta" });
    const failing = join(bad.repository, ".venv");
    const result = await prune(state, [], {
      remove: async (path) => {
        if (path === failing) throw new Error("denied");
        await rm(path, { recursive: true, force: true });
      },
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(
      result.text,
      new RegExp(`${bad.runDirectory} partly pruned`, "u"),
    );
    assert.match(
      result.text + result.errorText,
      new RegExp(`${failing.replaceAll(".", "\\.")}.*denied`, "u"),
    );
    assert.match(result.text, new RegExp(`${good.runDirectory} pruned`, "u"));
    assert.equal(await exists(join(good.repository, "node_modules")), false);
    assert.equal(await exists(failing), true);
  }));

test("keeps a tracked dist/ whose parent directory name looks like git pathspec magic", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, {
      task: "alpha",
      directories: [],
      tracked: { ":(top)q/dist/k.txt": "tracked\n" },
    });
    await writeFile(join(run.repository, ".git", "info", "exclude"), "dist\n", {
      flag: "a",
    });
    const result = await prune(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.equal(
      await exists(join(run.repository, ":(top)q", "dist", "k.txt")),
      true,
    );
  }));

test("an unreadable directory does not stop the estimate: its run is partly pruned and the other runs still prune", () =>
  withPruneState(async (state) => {
    const bad = await addRun(state, { task: "alpha" });
    const good = await addRun(state, { task: "beta" });
    const unreadable = join(bad.repository, "node_modules", "locked");
    await mkdir(unreadable);
    await writeFile(join(unreadable, "f"), "x");
    await chmod(unreadable, 0);
    try {
      const result = await prune(state);
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.errorText, "");
      assert.match(
        result.text,
        new RegExp(`${bad.runDirectory} partly pruned`, "u"),
      );
      assert.ok(
        result.text.includes(`failed: ${join(bad.repository, "node_modules")}`),
        result.text,
      );
      assert.match(result.text, new RegExp(`${good.runDirectory} pruned`, "u"));
      assert.equal(await exists(join(good.repository, "node_modules")), false);
    } finally {
      await chmod(unreadable, 0o700);
    }
  }));

test("keeps the cache of a task when a dependency removal in any of its runs failed", () =>
  withPruneState(async (state) => {
    const first = await addRun(state, { task: "alpha" });
    const second = await addRun(state, {
      task: "alpha",
      directory: "alpha-r2",
      archivedAs: "55555555-5555-4555-8555-555555555555",
    });
    const cache = await addCache(state, "alpha");
    const failing = join(first.repository, ".venv");
    const result = await prune(state, [], {
      remove: async (path) => {
        if (path === failing) throw new Error("denied");
        await rm(path, { recursive: true, force: true });
      },
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(
      result.text,
      new RegExp(`${first.runDirectory} partly pruned`, "u"),
    );
    assert.match(
      result.text,
      new RegExp(`${second.runDirectory} partly pruned`, "u"),
    );
    assert.ok(
      result.text.includes(`failed: ${cache}: kept, a dependency removal in`),
      result.text,
    );
    assert.equal(await exists(cache), true);
    assert.equal(await exists(failing), true);
  }));
