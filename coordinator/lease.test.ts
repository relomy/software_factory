/* oxlint-disable eslint/no-await-in-loop -- The rounds and releases run one at a time, in order. */
// The run lease: one per repository, and the whole-directory lease that excludes them all.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { abandonExecution } from "./abandon.ts";
import { acquireLease, listLeases, releaseLease } from "./lease.ts";
import { runPruneCommand } from "./prune.ts";
import { readRecord } from "../scripts/test-support/json-reader.ts";

const HELD = /Another task holds the single-active-task lease/;

async function withDirectory(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "lease-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("runs for two repositories hold leases together; one repository's second run is refused in any letter case", async () => {
  await withDirectory(async (directory) => {
    const one = await acquireLease(directory, "a", "Owner/One");
    const two = await acquireLease(directory, "b", "owner/two");
    await assert.rejects(acquireLease(directory, "c", "OWNER/ONE"), HELD);
    assert.equal((await listLeases(directory)).length, 2);
    await releaseLease(one, "a");
    await releaseLease(two, "b");
    assert.deepEqual(await readdir(directory), []);
  });
});

test("a run with no repository excludes every run and is excluded by every lease", async () => {
  await withDirectory(async (directory) => {
    const whole = await acquireLease(directory, "whole");
    await assert.rejects(acquireLease(directory, "x", "o/n"), HELD);
    await assert.rejects(acquireLease(directory, "y"), HELD);
    await releaseLease(whole, "whole");
    const repo = await acquireLease(directory, "r", "o/n");
    await assert.rejects(acquireLease(directory, "z"), /o\+n|repo-lease/);
    assert.deepEqual(await readdir(directory), [repo.path.split("/").pop()]);
    await releaseLease(repo, "r");
    assert.deepEqual(await readdir(directory), []);
  });
});

test("a retained lease blocks its own repository and the directory, not another repository", async () => {
  await withDirectory(async (directory) => {
    const kept = await acquireLease(directory, "k", "o/kept");
    kept.cleanupError = "children not confirmed stopped";
    await releaseLease(kept, "k");
    await assert.rejects(
      acquireLease(directory, "k2", "O/Kept"),
      /children not confirmed stopped/,
    );
    await assert.rejects(acquireLease(directory, "d"), HELD);
    const other = await acquireLease(directory, "o", "o/other");
    await releaseLease(other, "o");
  });
});

test("a release leaves a lease file owned by another run alone", async () => {
  await withDirectory(async (directory) => {
    const mine = await acquireLease(directory, "mine", "o/n");
    await writeFile(
      mine.path,
      JSON.stringify({ taskId: "theirs", pid: 1, token: "other" }),
    );
    await releaseLease(mine, "mine");
    assert.equal((await listLeases(directory)).length, 1);
  });
});

test("the directory and repository acquire never both succeed, and never both fail", async () => {
  await withDirectory(async (directory) => {
    for (let round = 0; round < 200; round++) {
      const results = await Promise.allSettled([
        acquireLease(directory, "whole"),
        acquireLease(directory, "repo", "o/n"),
      ]);
      const won = results.filter((result) => result.status === "fulfilled");
      assert.ok(won.length <= 1, `both held in round ${round}`);
      assert.equal(won.length, 1, `both refused in round ${round}`);
      for (const result of won)
        await releaseLease(
          result.value,
          result.value.path.includes("active") ? "whole" : "repo",
        );
      assert.deepEqual(await readdir(directory), []);
    }
  });
});

test("a refusal names the lease file it found, whichever kind holds it", async () => {
  await withDirectory(async (directory) => {
    await acquireLease(directory, "whole");
    await assert.rejects(
      acquireLease(directory, "y"),
      /lease active-task\.lock/,
    );
    await writeFile(join(directory, "active-task.lock"), "{not json");
    await assert.rejects(
      acquireLease(directory, "z"),
      /an unreadable lease; lease active-task\.lock/,
    );
    await rm(join(directory, "active-task.lock"));
    await acquireLease(directory, "r", "o/n");
    await assert.rejects(
      acquireLease(directory, "r2", "O/N"),
      /lease repo-lease\.o\+n\.lock/,
    );
  });
});

for (const kept of [false, true])
  test(`prune and abandon are refused while a ${kept ? "retained " : ""}repository lease exists, and name it`, async () => {
    await withDirectory(async (directory) => {
      const lease = await acquireLease(directory, "held", "o/n");
      if (kept) {
        lease.cleanupError = "children not confirmed stopped";
        await releaseLease(lease, "held");
      }
      const stderr: string[] = [];
      assert.equal(
        await runPruneCommand(["--state-dir", directory], {
          stderr: (line) => stderr.push(line),
          stdout: () => {},
        }),
        1,
      );
      assert.match(stderr.join("\n"), /lease repo-lease\.o\+n\.lock/);
      await assert.rejects(
        abandonExecution({
          stateDirectory: directory,
          taskId: "held",
          reason: "operator inspected",
          attestStopped: true,
          expectedDigest: "a".repeat(64),
        }),
        /lease repo-lease\.o\+n\.lock/,
      );
      assert.deepEqual(
        (await listLeases(directory)).map(({ path }) => path.split("/").pop()),
        ["repo-lease.o+n.lock"],
      );
    });
  });

test("a repository name that is not owner/name is refused, not widened to the whole directory", async () => {
  await withDirectory(async (directory) => {
    for (const repository of ["not a repo", "owner", "a/b/c", "o/n#1"])
      await assert.rejects(
        acquireLease(directory, "bad", repository),
        /Invalid repository/,
      );
    assert.deepEqual(await readdir(directory), []);
    for (const none of [undefined, null, ""]) {
      const whole = await acquireLease(directory, "whole", none);
      assert.equal(whole.path.split("/").pop(), "active-task.lock");
      await releaseLease(whole, "whole");
    }
  });
});

test("a refusal by a lease that cannot be read says how to clear it", async () => {
  await withDirectory(async (directory) => {
    await writeFile(join(directory, "repo-lease.o+n.lock"), "");
    await assert.rejects(
      acquireLease(directory, "r", "o/n"),
      /an unreadable lease; lease repo-lease\.o\+n\.lock\).*remove it by hand/s,
    );
  });
});

test("a lease file that is JSON but not a lease record is an unreadable lease, and its release leaves it", async () => {
  await withDirectory(async (directory) => {
    const held = await acquireLease(directory, "whole");
    const written = readRecord(await readFile(held.path, "utf8"));
    await writeFile(held.path, JSON.stringify({ ...written, pid: "1" }));
    await assert.rejects(
      acquireLease(directory, "z"),
      /an unreadable lease; lease active-task\.lock/,
    );
    await releaseLease(held, "whole");
    assert.deepEqual(await readdir(directory), ["active-task.lock"]);
  });
});
