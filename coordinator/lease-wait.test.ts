/* oxlint-disable eslint/no-await-in-loop -- The refusals run one at a time, in order. */
// Waiting for a lease, with a bound: a run, `abandon` and `explore publish` wait for the lease `prune` holds, and
// `prune --wait` waits for any live lease. A caller that asks for no wait is refused at once. A lease retained with a
// cleanup error is never waited for. Fixture state directories only.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { rmSync } from "node:fs";
import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { abandonExecution } from "./abandon.ts";
import { main } from "./cli.ts";
import { exploreFixture } from "./explore-fixtures.ts";
import {
  acquireLease,
  PRUNE_LEASE_OWNER,
  releaseLease,
  WAIT_FOR_PRUNE,
} from "./lease.ts";
import type { LeaseWait } from "./lease.ts";
import { exists, prune, withPruneState } from "./prune-fixture.ts";

const SHORT = {
  limitMs: 2000,
  pollMs: 10,
  holder: PRUNE_LEASE_OWNER,
  signal: undefined,
};
// A poll long enough that one sleep cannot be taken for load: ending well inside it shows nothing was waited for.
const LONG_POLL_MS = 60_000;
const NOT_WAITED_MS = 30_000;

test("a run that starts while prune holds the lease proceeds after prune releases it", () =>
  withPruneState(async ({ stateDirectory }) => {
    const pruneLease = await acquireLease(stateDirectory, "prune");
    const starting = acquireLease(stateDirectory, "task", "o/n", SHORT);
    await delay(60);
    await releaseLease(pruneLease, "prune");
    const lease = await starting;
    await releaseLease(lease, "task");
  }));

test("a run is refused as before once the bound passes, and at once for a lease another run holds", () =>
  withPruneState(async ({ stateDirectory }) => {
    const pruneLease = await acquireLease(stateDirectory, "prune");
    await assert.rejects(
      acquireLease(stateDirectory, "task", "o/n", { ...SHORT, limitMs: 50 }),
      /task prune, pid/u,
    );
    await releaseLease(pruneLease, "prune");
    const other = await acquireLease(stateDirectory, "other", "o/n");
    // A wait would end with this signal's reason, not with the refusal.
    await assert.rejects(
      acquireLease(stateDirectory, "task", "o/n", {
        ...SHORT,
        signal: AbortSignal.abort(new Error("waited")),
      }),
      /task other/u,
    );
    await releaseLease(other, "other");
    assert.equal(WAIT_FOR_PRUNE.holder, PRUNE_LEASE_OWNER);
  }));

// Holds `prune`'s lease while `operation` starts, and releases it `after` milliseconds later, or when it ends first.
async function whilePruneHolds<T>(
  stateDirectory: string,
  after: number,
  operation: () => Promise<T>,
) {
  const pruneLease = await acquireLease(stateDirectory, "prune");
  const ended = new AbortController();
  const released = delay(after, undefined, { signal: ended.signal })
    .catch(() => {})
    .then(() => releaseLease(pruneLease, "prune"));
  try {
    return await operation();
  } finally {
    ended.abort();
    await released;
  }
}

test("a call that asks for no wait is refused at once while prune holds the lease", () =>
  withPruneState(({ stateDirectory }) =>
    // A call that waited would take the lease once prune's is released, and so not be refused.
    whilePruneHolds(stateDirectory, 3000, () =>
      assert.rejects(
        acquireLease(stateDirectory, "task", "o/n"),
        /task prune, pid/u,
      ),
    ),
  ));

test("a caller that waits has to name what ends the wait on a cancel", () => {
  // Never called: `npm run typecheck` fails if either line below starts to compile.
  const unnamed = () => {
    // @ts-expect-error -- a wait without `signal`
    const wait: LeaseWait = { limitMs: 0, pollMs: 10 };
    // @ts-expect-error -- `WAIT_FOR_PRUNE` carries no `signal`
    return [wait, acquireLease("", "task", undefined, WAIT_FOR_PRUNE)];
  };
  assert.equal(typeof unnamed, "function");
});

test("abandon waits for the lease prune holds", () =>
  withPruneState(({ stateDirectory }) =>
    whilePruneHolds(stateDirectory, 100, () =>
      assert.rejects(
        abandonExecution({
          stateDirectory,
          taskId: "absent",
          reason: "stranded",
          attestStopped: true,
          expectedDigest: "0".repeat(64),
        }),
        // Read under abandon's own lease: a call that did not wait would be refused for prune's.
        /No saved state record exists/u,
      ),
    ),
  ));

test("explore publish waits for the lease prune holds", async (t) => {
  const f = await exploreFixture(t);
  assert.equal(await main(f.args, f.dependencies), 0);
  const { runId } = await f.saved();
  const stateDirectory = String(f.args.at(-1));
  assert.equal(
    await whilePruneHolds(stateDirectory, 100, () =>
      main(
        ["explore", "publish", ...f.args.slice(1), "--run-id", runId],
        f.dependencies,
      ),
    ),
    0,
  );
});

test("prune --wait starts once a live lease is released", () =>
  withPruneState(async (state) => {
    const live = await acquireLease(state.stateDirectory, "task");
    const pruning = prune(state, ["--wait", "5"], { waitPollMs: 10 });
    await delay(60);
    await releaseLease(live, "task");
    const result = await pruning;
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    assert.match(result.text, /runs: total 0/u);
  }));

test("prune --wait exits non-zero naming the holder when the bound passes, and without --wait does not wait", () =>
  withPruneState(async (state) => {
    const live = await acquireLease(state.stateDirectory, "busy-task", "o/n");
    const started = Date.now();
    const none = await prune(state, [], { waitPollMs: LONG_POLL_MS });
    assert.notEqual(none.exitCode, 0);
    assert.ok(Date.now() - started < NOT_WAITED_MS);
    const waitStarted = Date.now();
    const waited = await prune(state, ["--wait", "1"], { waitPollMs: 100 });
    assert.notEqual(waited.exitCode, 0);
    assert.match(waited.errorText, /busy-task/u);
    assert.ok(Date.now() - waitStarted >= 900);
    await releaseLease(live, "busy-task");
  }));

test("prune --wait does not wait for a lease retained with a cleanup error", () =>
  withPruneState(async (state) => {
    await writeFile(
      join(state.stateDirectory, "active-task.lock"),
      JSON.stringify({
        taskId: "stuck",
        pid: 1,
        token: "t",
        acquiredAt: "x",
        cleanupError: "children not confirmed stopped",
      }),
    );
    const started = Date.now();
    const result = await prune(state, ["--wait", "300"], {
      waitPollMs: LONG_POLL_MS,
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(result.errorText, /stuck.*children not confirmed stopped/u);
    assert.ok(Date.now() - started < NOT_WAITED_MS);
    assert.equal(
      await exists(join(state.stateDirectory, "active-task.lock")),
      true,
    );
  }));

test("prune refuses a --wait that is not a positive whole number of seconds", () =>
  withPruneState(async (state) => {
    for (const args of [["--wait"], ["--wait", "0"], ["--wait", "x"]]) {
      const result = await prune(state, args);
      assert.equal(result.exitCode, 2);
      assert.match(result.errorText, /--wait <seconds>/u);
    }
  }));

test("a lease file that is still being written is waited for, and one that stays unreadable is refused after a short grace", () =>
  withPruneState(async ({ stateDirectory }) => {
    const path = join(stateDirectory, "active-task.lock");
    await writeFile(path, "");
    const starting = acquireLease(stateDirectory, "task", "o/n", SHORT);
    await delay(60);
    await writeFile(
      path,
      JSON.stringify({ taskId: PRUNE_LEASE_OWNER, pid: 1, token: "t" }),
    );
    await delay(60);
    await rm(path);
    const lease = await starting;
    await releaseLease(lease, "task");
    await writeFile(path, "");
    const started = Date.now();
    await assert.rejects(
      acquireLease(stateDirectory, "task", "o/n", {
        ...SHORT,
        limitMs: 60_000,
      }),
      /cannot be read/u,
    );
    assert.ok(Date.now() - started < 10_000);
  }));

test("a wait for prune's lease ends at once when the run is stopped, with the stop's reason", () =>
  withPruneState(async ({ stateDirectory }) => {
    const pruneLease = await acquireLease(stateDirectory, "prune");
    const stop = new AbortController();
    const started = Date.now();
    const waiting = acquireLease(stateDirectory, "task", "o/n", {
      ...WAIT_FOR_PRUNE,
      signal: stop.signal,
    });
    await delay(50);
    stop.abort(new Error("Received SIGINT"));
    await assert.rejects(waiting, /Received SIGINT/u);
    assert.ok(Date.now() - started < NOT_WAITED_MS);
    await assert.rejects(
      acquireLease(stateDirectory, "task", "o/n", {
        ...WAIT_FOR_PRUNE,
        signal: stop.signal,
      }),
      /Received SIGINT/u,
    );
    await releaseLease(pruneLease, "prune");
  }));

test("a lease file that is gone when it is read is taken again, with no wait allowed", () =>
  withPruneState(async ({ stateDirectory }) => {
    // `open(..., "wx")` refuses a dangling link as existing, and reading it finds nothing: the holder just released it.
    const path = join(stateDirectory, "active-task.lock");
    await symlink(join(stateDirectory, "missing"), path);
    // Removed inside the timer callback: it runs before any later-expiring retry, however loaded the host is.
    const gone = delay(30).then(() => rmSync(path));
    const lease = await acquireLease(stateDirectory, "task");
    await gone;
    await releaseLease(lease, "task");
  }));
