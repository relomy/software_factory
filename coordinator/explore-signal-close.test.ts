// A signal that reaches an Explore run around its close, through `runExploreCommand` with the real handlers: a close the
// run confirmed releases the lease, one it could not confirm keeps it with `cleanupError` (ADR 0008), the record
// carries its termination reason before the close, and a signal in the run's last steps still ends it cleanly.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { mock } from "node:test";
import { CLEANUP_TIMEOUT_MS } from "./execution-cleanup.ts";
import {
  fakeTracker,
  gitConfig,
  withExploreFixture,
} from "./explore-activity-typed-fixtures.ts";
import { runExploreCommand } from "./explore.ts";
import { report } from "./fixtures/explore.ts";
import { listLeases, releaseLease } from "./lease.ts";
import { removeEntry } from "./prune-storage.ts";
import { saveRecordAtomically } from "./save-record.ts";

const handlers = (): [number, number] => [
  process.listenerCount("SIGINT"),
  process.listenerCount("SIGTERM"),
];

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`a ${signal} during the close that confirms the run's cleanup releases the lease and publishes nothing`, () =>
    withExploreFixture(async (fixture) => {
      const baseline = handlers();
      const seams = fixture.seams({
        close: () => {
          process.emit(signal);
          return Promise.resolve();
        },
      });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.notEqual(out.code, 0);
      assert.deepEqual(seams.published, [], "publication never began");
      const saved = await fixture.savedExplore();
      assert.equal(saved.terminationReason, "interrupted");
      assert.equal(saved.cleanupError, undefined);
      assert.deepEqual(saved.publication, { status: "not-published" });
      assert.deepEqual(await listLeases(fixture.canonical), []);
      assert.deepEqual(handlers(), baseline);
    }));

  test(`a ${signal} during a close that fails keeps the lease with cleanupError`, () =>
    withExploreFixture(async (fixture) => {
      const seams = fixture.seams({
        close: () => {
          process.emit(signal);
          return Promise.reject(new Error("children may still run"));
        },
      });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.notEqual(out.code, 0);
      assert.deepEqual(seams.published, []);
      assert.match(
        (await fixture.savedExplore()).cleanupError ?? "",
        /children may still run/u,
      );
      const leases = await listLeases(fixture.canonical);
      assert.equal(leases.length, 1);
      assert.match(
        leases[0]?.record?.cleanupError ?? "",
        /children may still run/u,
      );
    }));

  test(`a ${signal} during a close that times out keeps the lease with cleanupError`, () =>
    withExploreFixture(async (fixture) => {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        const seams = fixture.seams({
          close: () => {
            process.emit(signal);
            // Held until the cleanup window runs out.
            queueMicrotask(() => mock.timers.tick(CLEANUP_TIMEOUT_MS));
            return new Promise<void>(() => {});
          },
        });
        const out = await fixture.run(fixture.args(), seams.dependencies);
        assert.notEqual(out.code, 0);
      } finally {
        mock.timers.reset();
      }
      const leases = await listLeases(fixture.canonical);
      assert.equal(leases.length, 1);
      assert.match(
        leases[0]?.record?.cleanupError ?? "",
        /termination is unconfirmed/u,
      );
    }));

  test(`a ${signal} that stops the investigation is saved before the close, and the end fact after it`, () =>
    withExploreFixture(async (fixture) => {
      let atClose: Awaited<ReturnType<typeof fixture.savedExplore>> | undefined;
      const seams = fixture.seams({
        run: (_phase, _context) =>
          new Promise((_resolve, reject) => {
            process.emit(signal);
            setImmediate(() => reject(new Error("stopped")));
          }),
        close: async () => {
          atClose = await fixture.savedExplore();
        },
      });
      await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(atClose?.terminationReason, "interrupted");
      assert.equal(atClose?.finalEndedAt, undefined, "not ended until closed");
      const saved = await fixture.savedExplore();
      assert.equal(saved.terminationReason, "interrupted");
      assert.ok(saved.finalEndedAt);
    }));

  // The end-of-run steps after the close: the removal of the run's output and the label, then the lease's release.
  test(`a ${signal} during the end-of-run label removal still ends the run, releases the lease and removes the handlers`, () =>
    withExploreFixture(async (fixture) => {
      const baseline = handlers();
      let raised = false;
      let during = baseline;
      let leasesDuring = -1;
      const tracker = fakeTracker({
        labels: ["bug"],
        observe: async (operation) => {
          if (operation !== "remove" || raised) return;
          raised = true;
          during = handlers();
          leasesDuring = (await listLeases(fixture.canonical)).length;
          process.emit(signal);
        },
      });
      const seams = fixture.seams({ tracker });
      const out = await fixture.run(fixture.args(), seams.dependencies);
      assert.equal(raised, true);
      assert.deepEqual(
        [during[0] > baseline[0], during[1] > baseline[1]],
        [true, true],
        "the run's handlers were still installed",
      );
      assert.equal(leasesDuring, 1, "the lease was still held");
      assert.equal(out.code, 0);
      assert.deepEqual(await listLeases(fixture.canonical), []);
      assert.deepEqual(handlers(), baseline);
    }));

  // The removal of the run's output and the lease's release, each held by a signal through its injected operation.
  for (const window of ["run-output removal", "lease release"] as const)
    test(`a ${signal} during the ${window} leaves the end saved, the label removed and the lease released once`, () =>
      withExploreFixture(async (fixture) => {
        const baseline = handlers();
        let during: [number, number] | undefined;
        let releases = 0;
        const raise = () => {
          if (during) return;
          during = handlers();
          process.emit(signal);
        };
        // Ignored output is what the end-of-run removal takes.
        await writeFile(join(fixture.source, ".gitignore"), "node_modules/\n");
        gitConfig(fixture, "add", ".gitignore");
        gitConfig(fixture, "commit", "-q", "-m", "ignore");
        const tracker = fakeTracker({ labels: ["bug"] });
        const seams = fixture.seams({
          tracker,
          run: async () => {
            // Something for the end-of-run removal to remove.
            const { runRepository } = await fixture.savedExplore();
            assert.ok(runRepository?.repositoryPath);
            const output = join(runRepository.repositoryPath, "node_modules");
            await mkdir(output, { recursive: true });
            await writeFile(join(output, "file.txt"), "contents\n");
            return report;
          },
        });
        const out = await fixture.run(
          fixture.args().slice(1),
          {
            ...seams.dependencies,
            removeRunOutput: async (path) => {
              if (window === "run-output removal") raise();
              await removeEntry(path);
            },
            releaseLease: async (lease, id) => {
              releases += 1;
              if (window === "lease release") raise();
              await releaseLease(lease, id);
            },
          },
          { call: runExploreCommand },
        );
        assert.ok(during, `the run reached the ${window}`);
        assert.deepEqual(
          [during[0] > baseline[0], during[1] > baseline[1]],
          [true, true],
          "the run's handlers were still installed",
        );
        assert.equal(out.code, 0);
        const saved = await fixture.savedExplore();
        assert.equal(saved.terminationReason, "normal");
        assert.ok(saved.finalEndedAt);
        assert.deepEqual(tracker.labels, ["bug"], "the label was removed");
        assert.equal(releases, 1);
        assert.deepEqual(await listLeases(fixture.canonical), []);
        assert.deepEqual(handlers(), baseline);
      }));

  // The final save is the last step before the run's output is removed, its label ended and its lease released.
  test(`a ${signal} right after the final save still ends the label, releases the lease and removes the handlers`, () =>
    withExploreFixture(async (fixture) => {
      const baseline = handlers();
      let raised = false;
      let during = baseline;
      let leasesDuring = -1;
      const tracker = fakeTracker({
        labels: ["bug"],
        observe: async (operation) => {
          if (operation !== "remove") return;
          during = handlers();
          leasesDuring = (await listLeases(fixture.canonical)).length;
        },
      });
      const seams = fixture.seams({ tracker });
      const out = await fixture.run(
        fixture.args().slice(1),
        {
          ...seams.dependencies,
          saveRecord: async (path, contents) => {
            await saveRecordAtomically(path, contents);
            if (raised || !contents.includes('"finalEndedAt"')) return;
            raised = true;
            process.emit(signal);
          },
        },
        { call: runExploreCommand },
      );
      assert.equal(raised, true);
      // Each handler is a `once`: the one that fired is gone, and the other signal is still caught.
      const other = signal === "SIGINT" ? 1 : 0;
      assert.ok(
        during[other] > baseline[other],
        "the run's other handler was still installed at the label removal",
      );
      assert.equal(leasesDuring, 1, "the lease was still held");
      assert.equal(out.code, 0);
      assert.deepEqual(tracker.labels, ["bug"], "the label was ended");
      assert.deepEqual(await listLeases(fixture.canonical), []);
      assert.deepEqual(handlers(), baseline);
    }));
}

test("SIGINT, then SIGTERM while Explore's cleanup runs, closes once and ends the run", () =>
  withExploreFixture(async (fixture) => {
    const baseline = handlers();
    let closes = 0;
    const seams = fixture.seams({
      close: async () => {
        closes += 1;
        process.emit("SIGINT");
        await new Promise((resolve) => setTimeout(resolve, 20));
        process.emit("SIGTERM");
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
    });
    const out = await fixture.run(fixture.args(), seams.dependencies);
    assert.notEqual(out.code, 0);
    assert.equal(closes, 1);
    assert.equal(
      (await fixture.savedExplore()).terminationReason,
      "interrupted",
    );
    assert.deepEqual(await listLeases(fixture.canonical), []);
    assert.deepEqual(handlers(), baseline);
  }));
