import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectedTask } from "./model-selection-fixtures.ts";
import { runTask } from "./engine.ts";
import { acquireLease } from "./lease.ts";
import { task, coordinatorIdentity, implemented } from "./engine-fixtures.ts";

test("failed cleanup retains enforceable exclusion and its diagnostic", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    runTask(
      task,
      {
        async run() {
          return { result: "blocked", blocker: "fixture" };
        },
        async close() {
          throw new Error("termination uncertain");
        },
      },
      directory,
      { coordinatorIdentity },
    ),
    /termination uncertain/,
  );
  await assert.rejects(
    acquireLease(directory, "next"),
    /single-active-task lease/,
  );
  const lock = JSON.parse(
    await readFile(join(directory, "active-task.lock"), "utf8"),
  );
  assert.match(lock.cleanupError, /termination uncertain/);
  const saved = JSON.parse(
    await readFile(join(directory, `${task.id}.json`), "utf8"),
  );
  assert.match(saved.cleanupError, /termination uncertain/);
});

test("hanging engine cleanup expires with exclusion retained", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await mkdtemp(join(tmpdir(), "factory-cleanup-bound-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let entered;
  const closing = new Promise((yes) => {
    entered = yes;
  });
  const running = runTask(
    task,
    {
      async run() {
        return { result: "blocked", blocker: "fixture" };
      },
      close() {
        entered();
        return new Promise(() => {});
      },
    },
    directory,
    { coordinatorIdentity },
  );
  await closing;
  t.mock.timers.tick(30_000);
  await assert.rejects(running, /termination is unconfirmed/);
  await assert.rejects(
    acquireLease(directory, "next"),
    /single-active-task lease/,
  );
});

test("human question is terminal and preserved as an intervention event", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-question-test-"),
  );
  try {
    const state = await runTask(
      task,
      {
        async run(phase) {
          assert.equal(phase, "implementation");
          return {
            result: "question",
            questions: ["Which config file is authoritative?"],
          };
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );

    assert.equal(state.status, "needs-human");
    assert.deepEqual(state.questions, ["Which config file is authoritative?"]);
    assert.deepEqual(
      state.events.map(({ type, phase }) => ({ type, phase })),
      [
        { type: "task-started", phase: undefined },
        { type: "human-question", phase: "implementation" },
      ],
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

for (const provider of ["codex", "claude"])
  test(`${provider}: review correction loop stops at two cycles`, async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "factory-cap-test-"));
    let nextHead = 3;
    const calls = [];
    try {
      const state = await selectedTask(
        provider,
        task,
        {
          async run(phase, context) {
            calls.push(phase);

            if (phase === "implementation" || phase === "correction") {
              const head = String(nextHead).repeat(40);
              nextHead += 1;
              return implemented(head);
            }
            if (phase === "checks") return { result: "passed" };
            return {
              result: "blocking",
              findings: ["unresolved requirement failure"],
              reviewedHead: context.currentHead,
            };
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      );

      assert.equal(state.status, "human-review");
      assert.equal(state.correctionCycles, 2);
      assert.equal(calls.filter((phase) => phase === "correction").length, 2);
      assert.deepEqual(calls, [
        "implementation",
        "checks",
        "review",
        "correction",
        "checks",
        "review",
        "correction",
        "checks",
        "review",
      ]);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

test("single-active-task lease rejects a concurrent run", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "factory-lease-test-"));
  let markEntered;
  let releaseFirst;
  const entered = new Promise((resolve) => {
    markEntered = resolve;
  });
  const blocked = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  try {
    const firstRun = runTask(
      task,
      {
        async run() {
          markEntered();
          await blocked;
          return { result: "question", questions: ["Finished?"] };
        },
      },
      stateDirectory,
      { coordinatorIdentity },
    );
    await entered;
    await assert.rejects(
      runTask(
        { ...task, id: "second-task" },
        {
          async run() {
            throw new Error("must not run");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /single-active-task lease/,
    );
    releaseFirst();
    assert.equal((await firstRun).status, "needs-human");
  } finally {
    releaseFirst();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("stale lease is preserved and fails closed for explicit inspection", async () => {
  const stateDirectory = await mkdtemp(
    join(tmpdir(), "factory-stale-lease-test-"),
  );
  const lockPath = join(stateDirectory, "active-task.lock");
  const staleLock = JSON.stringify({
    taskId: "old-task",
    pid: 999999,
    token: "retained",
  });
  try {
    await writeFile(lockPath, staleLock, { mode: 0o600 });
    await assert.rejects(
      runTask(
        task,
        {
          async run() {
            throw new Error("must not run");
          },
        },
        stateDirectory,
        { coordinatorIdentity },
      ),
      /task old-task, pid 999999/,
    );
    assert.equal(await readFile(lockPath, "utf8"), staleLock);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
