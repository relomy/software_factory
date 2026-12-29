/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// What stops `prune --clean-checkouts` part way or keeps it from starting: an interrupt, a checkout with nothing to
// delete, and a listing git does not finish. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, readdir, rm, unlink, writeFile } from "node:fs/promises";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  file,
  markerOf,
  NOW,
  oldRun,
  withFlag,
  write,
} from "./prune-checkouts-fixture.ts";
import { exists, withPruneState } from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";

for (const args of [[], ["--dry-run"]])
  test(`an interrupt while checkouts are planned ends the prune ${args.join(" ")}`, async () => {
    await withPruneState(async (state) => {
      const run = await oldRun(state);
      // The clock is read once the interrupt handlers are in place.
      const result = await withFlag(state, args, {
        now: () => {
          process.emit("SIGINT");
          return NOW;
        },
      });
      assert.equal(result.exitCode, 1, result.text);
      assert.match(result.errorText, /interrupted by SIGINT/u);
      assert.doesNotMatch(result.text, /would clean|cleaned/u);
      assert.equal(await exists(markerOf(run)), false);
    });
  });

test("an interrupt leaves the checkouts not yet started unmarked", async () => {
  await withPruneState(async (state) => {
    const runs = [await oldRun(state, "a"), await oldRun(state, "b")];
    const result = await withFlag(state, [], {
      removeFile: async (path) => {
        await unlink(path);
        process.emit("SIGINT");
      },
    });
    assert.match(result.text, /checkout kept: interrupted/u);
    const marked = await Promise.all(runs.map((run) => exists(markerOf(run))));
    assert.deepEqual(marked.toSorted(), [false, true], result.text);
  });
});

test("an interrupt after a build folder leaves the next one", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    await write(run, ".git/info/exclude", "bin/\nobj/\n");
    await write(run, "App/App.csproj", "<Project/>\n");
    await write(run, "App/bin/App.dll", "dll");
    await write(run, "App/obj/x.cache", "obj");
    const result = await withFlag(state, [], {
      remove: async (path) => {
        await removeEntry(path);
        process.emit("SIGINT");
      },
    });
    assert.equal((await readdir(file(run, "App"))).length, 2, result.text);
  });
});

test("a checkout with nothing to delete is not judged by the records again", async () => {
  await withPruneState(async (state) => {
    const cleaned = await oldRun(state, "b");
    await withFlag(state);
    await oldRun(state, "a");
    const result = await withFlag(state, [], {
      removeFile: async (path) => {
        await rm(cleaned.recordPath, { force: true });
        await unlink(path);
      },
    });
    assert.doesNotMatch(result.text, /checkout kept/u);
    assert.match(result.text, /nothing to delete 1/u);
  });
});

test("an empty tracked folder of a checkout never cleaned stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    await unlink(file(run, "src/app.ts"));
    await writeFile(file(run, "README.md"), "edited\n");
    const result = await withFlag(state);
    assert.match(result.text, /nothing to delete 1/u);
    assert.equal(await exists(file(run, "src")), true);
  });
});

test("an empty tracked folder of a cleaned checkout goes", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    await withFlag(state);
    await mkdir(file(run, "src"));
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "src")), false, result.text);
  });
});

test("a listing of HEAD that git does not finish keeps the whole checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state);
    // `ls-tree` lists `README.md` before it fails at the folder whose tree is gone.
    const tree = git(run.repository, "rev-parse", "HEAD:src");
    await unlink(
      file(run, `.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`),
    );
    const result = await withFlag(state);
    assert.match(result.text, /checkout kept: .*git ls-tree.* failed/u);
    assert.equal(await exists(file(run, "README.md")), true);
  });
});
