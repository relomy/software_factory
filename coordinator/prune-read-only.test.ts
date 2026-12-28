/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Read-only directories inside a path selected for removal: `prune` and run-end cleanup give the owner access, then
// remove them; a symlink is unlinked and its target keeps its mode. Fixture state directories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import fsPromises, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createScratchRepo } from "../scripts/test-support/scratch-git-repo.ts";
import {
  addCache,
  addRun,
  exists,
  prune,
  withPruneState,
} from "./prune-fixture.ts";
import type { PruneState, RunFixture } from "./prune-fixture.ts";
import { loadRecords } from "./prune-records.ts";
import { removeEntry } from "./prune-storage.ts";
import { pruneFinishedRun } from "./prune.ts";

const clock = { now: () => new Date("2027-01-10T12:00:00.000Z") };

/** `root/a/b` as `0500` directories holding `0400` files; the paths to restore if a test fails midway. */
async function readOnlyTree(root: string) {
  const outer = join(root, "a");
  const inner = join(outer, "b");
  await mkdir(inner, { recursive: true });
  for (const file of [join(outer, "f"), join(inner, "g")]) {
    await writeFile(file, "x");
    await chmod(file, 0o400);
  }
  await chmod(inner, 0o500);
  await chmod(outer, 0o500);
  return [outer, inner];
}

async function restore(paths: string[]) {
  for (const path of paths) await chmod(path, 0o700).catch(() => undefined);
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;

test("prune removes read-only directories and files inside a temp folder, a dependency directory and a task cache", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const cache = await addCache(state, "done");
    const agent = join(run.runDirectory, "tmp", "agent-1");
    const stuck = [
      ...(await readOnlyTree(agent)),
      ...(await readOnlyTree(join(run.repository, "node_modules"))),
      ...(await readOnlyTree(cache)),
    ];
    try {
      const result = await prune(state, [], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      for (const path of [agent, join(run.repository, "node_modules"), cache])
        assert.equal(await exists(path), false, path);
    } finally {
      await restore(stuck);
    }
  }));

/** The end-of-run cleanup of `run`, from its saved record, as a run that has just ended calls it. */
async function finishRunLines({ stateDirectory }: PruneState, run: RunFixture) {
  const { saved } = await loadRecords(stateDirectory);
  const lines: string[] = [];
  for (const { taskId, record } of saved)
    if (record.runRepository?.repositoryPath === run.repository)
      await pruneFinishedRun({
        stateDirectory,
        taskId,
        state: record,
        stderr: (line) => lines.push(line),
      });
  return lines;
}

// A run that is cleaned up says nothing.
async function finishRunSilently(state: PruneState, run: RunFixture) {
  assert.deepEqual(await finishRunLines(state, run), []);
}

// Permission bits are not enforced for root, so a test that needs a refusal cannot run as it.
const NOT_ROOT = { skip: process.getuid?.() === 0 && "root is never refused" };

test("run-end cleanup empties a dependency directory and a task cache holding read-only directories", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const cache = await addCache(state, "done");
    const modules = join(run.repository, "node_modules");
    const stuck = [
      ...(await readOnlyTree(modules)),
      ...(await readOnlyTree(cache)),
    ];
    try {
      await finishRunSilently(state, run);
      assert.equal(await exists(modules), false);
      assert.equal(await exists(cache), false);
    } finally {
      await restore(stuck);
    }
  }));

test("a dependency directory that is 0555 all the way down is pruned", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const modules = join(run.repository, "node_modules");
    const inner = join(modules, "a");
    await mkdir(inner);
    await writeFile(join(inner, "f"), "x");
    await chmod(inner, 0o555);
    await chmod(modules, 0o555);
    try {
      const result = await prune(state, [], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.equal(await exists(modules), false);
    } finally {
      await restore([modules, inner]);
    }
  }));

// Removal opens these up, so a repository beneath one must keep its dependency directory. 0000, 0300 and 0100 hide the
// names; 0400 and 0600 list them but do not let the walk enter them.
const UNREADABLE = [0o000, 0o300, 0o100, 0o400, 0o600];

const SCENARIOS = [
  {
    name: "prune of a failed run",
    status: "failed",
    act: async (state: PruneState) => (await prune(state, [], clock)).text,
  },
  {
    name: "prune of a successful run",
    status: "human-review",
    act: async (state: PruneState) => (await prune(state, [], clock)).text,
  },
  {
    name: "run-end cleanup",
    status: "human-review",
    act: async (state: PruneState, run: RunFixture) => {
      const lines = await finishRunLines(state, run);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.ok(
        lines[0]?.startsWith(`Kept run output of ${run.runDirectory}: `),
        lines[0],
      );
      return undefined;
    },
  },
];

for (const { name, status, act } of SCENARIOS)
  for (const bits of UNREADABLE)
    test(`${name} keeps a repository beneath a directory of mode 0${bits.toString(8).padStart(3, "0")}`, () =>
      withPruneState(async (state) => {
        const run = await addRun(state, { task: "done", status });
        const cache = await addCache(state, "done");
        const locked = join(run.repository, "node_modules", "locked");
        const clone = join(locked, "clone");
        createScratchRepo(clone);
        await writeFile(join(clone, "uncommitted.js"), "new\n");
        await chmod(locked, bits);
        try {
          const text = await act(state, run);
          assert.equal(await exists(locked), true);
          assert.equal(await mode(locked), bits);
          await chmod(locked, 0o700);
          assert.equal(await exists(join(clone, "uncommitted.js")), true);
          assert.equal(await exists(join(run.repository, ".venv")), true);
          assert.equal(await exists(cache), true);
          if (text !== undefined)
            assert.ok(
              text.includes("skipped: ") && text.includes("cannot be listed"),
              text,
            );
        } finally {
          await restore([locked]);
        }
      }));

test("a symlink to a read-only directory outside the folder is unlinked and its target is left as it was", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-prune-readonly-"));
  const folder = join(root, "folder");
  const outside = join(root, "outside");
  await mkdir(folder);
  await mkdir(outside);
  await writeFile(join(outside, "keep.txt"), "keep\n");
  await chmod(outside, 0o500);
  await symlink(outside, join(folder, "link"));
  try {
    await removeEntry(folder);
    assert.equal(await exists(folder), false);
    assert.equal(await mode(outside), 0o500);
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep\n");
  } finally {
    await restore([outside]);
    await rm(root, { recursive: true, force: true });
  }
});

test("a dry run leaves every mode as it was", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    const stuck = await readOnlyTree(join(run.runDirectory, "tmp", "agent-1"));
    try {
      const result = await prune(state, ["--dry-run"], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      for (const path of stuck) assert.equal(await mode(path), 0o500);
    } finally {
      await restore(stuck);
    }
  }));

test(
  "a dependency directory in a read-only parent skips its run, in a dry run and a real one, and the other runs still prune",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const bad = await addRun(state, { task: "bad" });
      const good = await addRun(state, { task: "good" });
      const modules = join(bad.repository, "node_modules");
      // The parent of the selected directory is not prune's to open up.
      await chmod(bad.repository, 0o500);
      try {
        const reason = `${bad.runDirectory} skipped: ${bad.repository} is read-only, so `;
        const skipLine = (text: string) =>
          text.split("\n").find((line) => line.startsWith(reason));
        const dry = await prune(state, ["--dry-run"]);
        assert.equal(dry.exitCode, 0, dry.text + dry.errorText);
        assert.ok(
          skipLine(dry.text)?.includes(`so ${modules} cannot`),
          dry.text,
        );
        const result = await prune(state);
        assert.equal(result.exitCode, 0, result.text + result.errorText);
        assert.equal(result.errorText, "");
        assert.ok(skipLine(result.text), result.text);
        assert.equal(skipLine(result.text), skipLine(dry.text));
        assert.equal(await mode(bad.repository), 0o500);
        assert.equal(await exists(modules), true);
        assert.equal(await exists(join(modules, "file.txt")), true);
        assert.equal(
          await exists(join(good.repository, "node_modules")),
          false,
        );
      } finally {
        await restore([bad.repository]);
      }
    }),
);

test("a removal that still fails is reported as partly pruned and the other runs still prune", () =>
  withPruneState(async (state) => {
    const bad = await addRun(state, { task: "bad" });
    const good = await addRun(state, { task: "good" });
    const failing = join(bad.repository, "node_modules");
    const result = await prune(state, [], {
      remove: async (path) => {
        if (path === failing) throw new Error("EBUSY injected");
        await removeEntry(path);
      },
    });
    assert.equal(result.exitCode, 1, result.text);
    assert.equal(result.errorText, "");
    assert.match(
      result.text,
      new RegExp(`${bad.runDirectory} partly pruned`, "u"),
    );
    assert.ok(
      result.text.includes(`  failed: ${failing}: EBUSY injected`),
      result.text,
    );
    assert.equal(await exists(join(good.repository, "node_modules")), false);
  }));

test("an empty directory whose mode cannot be changed is still removed", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-prune-readonly-"));
  const folder = join(root, "folder");
  const empty = join(folder, "empty");
  await mkdir(empty, { recursive: true });
  await chmod(empty, 0o555);
  const { chmod: realChmod } = fsPromises;
  // Another user's directory: the mode change is refused although the removal is allowed.
  fsPromises.chmod = async (path, bits) => {
    if (String(path) === empty) throw new Error("EPERM injected");
    return realChmod(path, bits);
  };
  syncBuiltinESMExports();
  try {
    await removeEntry(folder);
    assert.equal(await exists(folder), false);
  } finally {
    fsPromises.chmod = realChmod;
    syncBuiltinESMExports();
    await restore([empty, folder]);
    await rm(root, { recursive: true, force: true });
  }
});

test("a directory whose emptying fails is put back to the mode it had", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-prune-readonly-"));
  const folder = join(root, "folder");
  const stuck = await readOnlyTree(folder);
  const [outer = "", inner = ""] = stuck;
  const folderMode = await mode(folder);
  const { unlink } = fsPromises;
  // A removal that cannot be made to fail by mode alone: the owner can always open the directory up.
  fsPromises.unlink = async (path) => {
    if (String(path) === join(inner, "g")) throw new Error("EBUSY injected");
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(removeEntry(folder), /EBUSY injected/u);
    assert.equal(await mode(inner), 0o500);
    assert.equal(await mode(outer), 0o500);
    assert.equal(await mode(folder), folderMode);
  } finally {
    fsPromises.unlink = unlink;
    syncBuiltinESMExports();
    await restore([...stuck, folder]);
    await rm(root, { recursive: true, force: true });
  }
});

test("a dry run still estimates a tree holding a directory with no permissions", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    // A cache is not searched for repositories, so the estimate walks into it.
    const locked = join(await addCache(state, "done"), "locked");
    await mkdir(locked);
    await writeFile(join(locked, "f"), "x");
    await chmod(locked, 0);
    try {
      const result = await prune(state, ["--dry-run"], clock);
      assert.equal(result.exitCode, 0, result.text + result.errorText);
      assert.ok(result.text.includes(`${run.runDirectory} would prune`));
      assert.equal(await mode(locked), 0);
    } finally {
      await restore([locked]);
    }
  }));

test(
  "run-end cleanup names the directory that keeps a run's output",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const run = await addRun(state, { task: "done" });
      const unreadable = join(run.repository, "node_modules", "locked");
      await mkdir(unreadable);
      await chmod(unreadable, 0);
      try {
        const lines = await finishRunLines(state, run);
        assert.equal(lines.length, 1, lines.join("\n"));
        assert.ok(
          lines[0]?.includes(`${unreadable} cannot be listed`),
          lines[0],
        );
        assert.ok(lines[0]?.includes(run.runDirectory), lines[0]);
        assert.equal(await exists(join(run.repository, "node_modules")), true);
      } finally {
        await restore([unreadable]);
      }
    }),
);

test(
  "run-end cleanup of a later run of the task names the directory that keeps an earlier run's output",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const earlier = await addRun(state, {
        task: "done",
        directory: "done-1",
        archivedAs: "first",
      });
      const later = await addRun(state, { task: "done" });
      await addCache(state, "done");
      const unreadable = join(earlier.repository, "node_modules", "locked");
      await mkdir(unreadable);
      await chmod(unreadable, 0);
      try {
        const lines = await finishRunLines(state, later);
        assert.equal(lines.length, 1, lines.join("\n"));
        assert.ok(
          lines[0]?.includes(`${unreadable} cannot be listed`),
          lines[0],
        );
        assert.ok(lines[0]?.includes(later.runDirectory), lines[0]);
        assert.equal(
          await exists(join(later.repository, "node_modules")),
          true,
        );
      } finally {
        await restore([unreadable]);
      }
    }),
);

test(
  "run-end cleanup advises chmod for a directory that cannot be listed, and only for it",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const run = await addRun(state, { task: "done" });
      const unreadable = join(run.repository, "node_modules", "locked");
      await mkdir(unreadable);
      await chmod(unreadable, 0);
      try {
        const lines = await finishRunLines(state, run);
        assert.ok(lines[0]?.includes(`chmod u+rwx`), lines[0]);
      } finally {
        await restore([unreadable]);
      }
    }),
);

test("run-end cleanup does not advise chmod for a repository inside a dependency directory", () =>
  withPruneState(async (state) => {
    const run = await addRun(state, { task: "done" });
    createScratchRepo(join(run.repository, "node_modules", "clone"));
    const lines = await finishRunLines(state, run);
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.ok(lines[0]?.includes("holds a git repository"), lines[0]);
    assert.ok(!lines[0]?.includes("chmod"), lines[0]);
    assert.ok(lines[0]?.includes("move or remove it"), lines[0]);
  }));

test(
  "run-end cleanup tells the user to restore the parent, not to chmod it, for a read-only parent",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const run = await addRun(state, { task: "done" });
      await chmod(run.repository, 0o500);
      try {
        const lines = await finishRunLines(state, run);
        assert.equal(lines.length, 1, lines.join("\n"));
        assert.ok(lines[0]?.includes("is read-only, so "), lines[0]);
        assert.ok(!lines[0]?.includes("chmod"), lines[0]);
        assert.ok(
          lines[0]?.includes(`restore write permission to ${run.repository}`),
          lines[0],
        );
      } finally {
        await restore([run.repository]);
      }
    }),
);

test(
  "a read-only parent does not hide a repository inside the dependency directory",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const run = await addRun(state, { task: "done" });
      const modules = join(run.repository, "node_modules");
      createScratchRepo(join(modules, "clone"));
      await chmod(run.repository, 0o500);
      try {
        const dry = await prune(state, ["--dry-run"]);
        assert.equal(dry.exitCode, 0, dry.text + dry.errorText);
        assert.ok(
          dry.text.includes(`${modules} holds a git repository`),
          dry.text,
        );
        assert.ok(
          dry.text.includes(`${run.repository} is read-only, so ${modules}`),
          dry.text,
        );
        const lines = await finishRunLines(state, run);
        assert.ok(lines[0]?.includes("move or remove it"), lines[0]);
        assert.ok(lines[0]?.includes("restore write permission"), lines[0]);
      } finally {
        await restore([run.repository]);
      }
    }),
);

test(
  "an unreadable dependency directory skips its run and the other runs still prune",
  NOT_ROOT,
  () =>
    withPruneState(async (state) => {
      const bad = await addRun(state, { task: "alpha" });
      const good = await addRun(state, { task: "beta" });
      const unreadable = join(bad.repository, "node_modules", "locked");
      await mkdir(unreadable);
      await writeFile(join(unreadable, "f"), "x");
      await chmod(unreadable, 0);
      try {
        const result = await prune(state);
        assert.equal(result.exitCode, 0, result.text + result.errorText);
        assert.ok(
          result.text.includes(
            `${bad.runDirectory} skipped: ${unreadable} cannot be listed`,
          ),
          result.text,
        );
        assert.equal(
          await exists(join(good.repository, "node_modules")),
          false,
        );
      } finally {
        await restore([unreadable]);
      }
    }),
);
