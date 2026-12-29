/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// What `checkout-cleaned.json` records: the worktrees `prune --clean-checkouts` set out to delete from, which alone have
// their unstaged deletions passed over afterwards. Fixture state directories, temporary git repositories and an injected
// clock only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  admin,
  cleaned,
  clock,
  factoryRun,
  markerOf,
  put,
  secondWorktree,
  tracked,
  withFlag,
} from "./prune-checkouts-fixture.ts";
import type { Run } from "./prune-checkouts-fixture.ts";
import { exists, prune, withPruneState } from "./prune-fixture.ts";
import type { PruneState } from "./prune-fixture.ts";

const marker = async (run: Run): Promise<unknown> =>
  JSON.parse(await readFile(markerOf(run), "utf8"));

// A prune that has a dependency directory to take: whether it took it, or what it said.
async function assertJudged(
  state: PruneState,
  run: Run,
  dirty: boolean,
  flag = false,
) {
  await put(run.repository, "node_modules/left.txt", "again\n");
  const result = flag ? await withFlag(state) : await prune(state, [], clock);
  assert.equal(/skipped: dirty/u.test(result.text), dirty, result.text);
  assert.equal(
    await exists(join(run.repository, "node_modules")),
    dirty,
    result.text,
  );
}

test("the marker names the worktrees to be cleaned before the first deletion", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const seen: unknown[] = [];
    await withFlag(state, [], {
      removeFile: async (path) => {
        seen.push(await marker(run));
        await unlink(path);
      },
    });
    assert.deepEqual(seen[0], {
      cleanedAt: clock.now().toISOString(),
      worktrees: ["factory-t"],
    });
  });
});

test("a worktree with nothing tracked to delete is not recorded", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    for (const path of tracked(run.worktree))
      await writeFile(join(run.worktree, path), "edited\n");
    await cleaned(state);
    assert.deepEqual(await marker(run), {
      cleanedAt: clock.now().toISOString(),
      worktrees: [],
    });
  });
});

test("a worktree locked after it was cleaned is still not read as work", async () => {
  for (const flag of [false, true])
    await withPruneState(async (state) => {
      const run = await factoryRun(state);
      await cleaned(state);
      git(run.repository, "worktree", "lock", run.worktree);
      await assertJudged(state, run, false, flag);
    });
});

test("an unstaged deletion in a worktree cleaning never reached counts as work", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    git(run.repository, "config", "extensions.worktreeConfig", "true");
    const redirect = join(admin(run), "config.worktree");
    await writeFile(redirect, `[core]\n\tworktree = ${run.repository}\n`);
    await cleaned(state);
    await writeFile(redirect, "");
    await unlink(join(run.worktree, "app.ts"));
    await assertJudged(state, run, true);
  });
});

test("later cleanings add their worktrees to those an interrupted one recorded", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const interrupted = await withFlag(state, [], {
      removeFile: async (path) => {
        await unlink(path);
        if (path.startsWith(run.worktree)) process.emit("SIGINT");
      },
    });
    assert.equal(interrupted.exitCode, 1, interrupted.text);
    secondWorktree(run);
    await cleaned(state);
    const third = join(run.repository, ".sandcastle", "worktrees", "third");
    git(run.repository, "worktree", "add", "-q", "-b", "third", third);
    // A day later: the marker keeps the time of the first cleaning.
    const later = new Date(clock.now().getTime() + 24 * 60 * 60_000);
    await withFlag(state, [], { now: () => later });
    assert.deepEqual(await marker(run), {
      cleanedAt: clock.now().toISOString(),
      worktrees: ["factory-t", "second", "third"],
    });
    await assertJudged(state, run, false);
  });
});

const UNREADABLE: [string, (run: Run) => Promise<unknown>][] = [
  ...[
    '{"cleanedAt":"2027-01-10T12:00:00.000Z"}',
    "not json",
    "null",
    '{"worktrees":"factory-t"}',
    '{"worktrees":["factory-t",1]}',
  ].map((text): [string, (run: Run) => Promise<unknown>] => [
    text,
    (run) => writeFile(markerOf(run), text),
  ]),
  [
    "a link to a list",
    async (run) => {
      const target = join(run.runDirectory, "tmp", "marker.json");
      await rename(markerOf(run), target);
      await symlink(target, markerOf(run));
    },
  ],
  [
    "a folder",
    async (run) => {
      await rm(markerOf(run));
      await mkdir(markerOf(run));
    },
  ],
];

for (const [name, spoil] of UNREADABLE)
  test(`a marker that holds ${name} records no worktree`, async () => {
    await withPruneState(async (state) => {
      const run = await factoryRun(state);
      await cleaned(state);
      await spoil(run);
      await assertJudged(state, run, true);
    });
  });

test("a cleaning records its worktrees over a marker that names none", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await writeFile(markerOf(run), "not json");
    await cleaned(state);
    await assertJudged(state, run, false);
  });
});

test("a recorded worktree that has become a link is judged in full", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    await cleaned(state);
    const moved = join(run.runDirectory, "tmp", "moved");
    await rename(run.worktree, moved);
    await symlink(moved, run.worktree);
    await assertJudged(state, run, true);
  });
});

test("writing the marker follows no link left in its place for the temporary file", async () => {
  await withPruneState(async (state) => {
    const run = await factoryRun(state);
    const outside = join(state.stateDirectory, "outside");
    await writeFile(outside, "mine\n");
    await symlink(outside, `${markerOf(run)}.tmp`);
    await cleaned(state);
    assert.equal(await readFile(outside, "utf8"), "mine\n");
    assert.equal(await exists(join(run.worktree, "app.ts")), false);
  });
});
