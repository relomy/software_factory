// `update-branch` stopped by a real signal, through the real command (`runUpdateBranchCommand`) in a real child
// process. The slow step is a real process that the run's signal must stop. The overall deadline is the same abort and
// is tested in-process with a mocked clock, because a real one is at least a minute.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { childEnv } from "../scripts/test-support/child-env.ts";
import { CLEANUP_TIMEOUT_MS } from "./execution-cleanup.ts";
import { listLeases } from "./lease.ts";
import { assertCanonicalAdmission } from "./activity.ts";
import { waitForFile } from "./file-barrier.ts";
import { PR_BRANCH, scenario, seedWith } from "./update-branch-fixture.ts";
import { runUpdateBranchCommand } from "./update-branch-command.ts";

const child = fileURLToPath(
  new URL("./update-branch-signal-child.ts", import.meta.url),
);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The slow step is a process of its own: a failure before the signal reaches it leaves it running, so it is stopped by
// its PID, whatever the test did.
function stopSlowStep(shared: string) {
  try {
    process.kill(
      Number(readFileSync(join(shared, "slow.pid"), "utf8")),
      "SIGKILL",
    );
  } catch {
    // Never started, or already gone.
  }
}

for (const signal of ["SIGTERM", "SIGINT"] as const)
  test(`a real ${signal} stops the command: the slow step ends, nothing is pushed, the record is concluded and the labels and lease are released`, async () => {
    const root = mkdtempSync(join(tmpdir(), "update-branch-signal-"));
    const shared = join(root, "shared");
    const processes: ReturnType<typeof spawn>[] = [];
    try {
      const context = scenario(root);
      context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
      // The target's commands come from the base tip.
      context.onBase({
        "b.txt": "base\n",
        ".factory.json": JSON.stringify({ checks: ["true"] }),
      });
      context.clone();
      const home = join(root, "home");
      const canonical = join(
        home,
        ".local",
        "share",
        "software-factory",
        "coordinator",
      );
      mkdirSync(canonical, { recursive: true });
      mkdirSync(shared);
      writeFileSync(join(shared, "labels.json"), JSON.stringify(["bug"]));
      const before = context.remoteHead();

      const proc = spawn(
        process.execPath,
        [
          child,
          "--pr",
          "7",
          "--repo",
          context.checkout,
          "--runner",
          "sandcastle",
          "--claude-token-file",
          "/unused",
        ],
        {
          env: childEnv({
            ...process.env,
            HOME: home,
            UB_SHARED: shared,
            UB_ORIGIN: context.origin,
            UB_BRANCH: PR_BRANCH,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      processes.push(proc);
      let stderr = "";
      proc.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = new Promise<number | null>((resolve) =>
        proc.on("close", resolve),
      );

      // A child that dies before its slow step is a failure to read, not a minute of waiting.
      await Promise.race([
        waitForFile(join(shared, "checks.started")),
        closed.then((exit) => {
          throw new Error(
            `the command ended early (${exit}): ${stderr}${existsSync(join(shared, "comments.log")) ? readFileSync(join(shared, "comments.log"), "utf8") : ""}`,
          );
        }),
      ]);
      const slow = Number(readFileSync(join(shared, "slow.pid"), "utf8"));
      assert.ok(alive(slow), "the slow step is running");
      assert.deepEqual(
        JSON.parse(readFileSync(join(shared, "labels.json"), "utf8")),
        ["bug", "agent:in-progress"],
        "the run is marked while it works",
      );

      proc.kill(signal);
      // The close is held: the run is cleaning up when the checks below look, and ends when the close is released.
      await waitForFile(join(shared, "close.log"));
      await waitForFile(join(shared, `signal.${signal}`));
      writeFileSync(join(shared, "close.release"), "");
      const code = await closed;

      // needs-human: exit 3. The process exited by itself, not by the signal's default action.
      assert.equal(code, 3, stderr);
      assert.equal(context.remoteHead(), before, "nothing was pushed");
      for (let tries = 0; alive(slow) && tries < 100; tries += 1)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Poll until the stopped step is gone.
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(alive(slow), false, "the slow step was stopped");
      assert.deepEqual(await listLeases(canonical), []);
      assert.equal(
        existsSync(join(shared, "sandbox.teardown")),
        true,
        "Sandcastle's own teardown still ran",
      );
      assert.equal(
        readFileSync(join(shared, "close.log"), "utf8"),
        "closed\n",
        "the close ran once",
      );
      assert.deepEqual(
        JSON.parse(readFileSync(join(shared, "labels.json"), "utf8")),
        ["bug", "agent:needs-attention"],
        "agent:in-progress is removed",
      );
      const [name] = readdirSync(canonical).filter((file) =>
        file.startsWith("update-branch-"),
      );
      const saved = JSON.parse(
        readFileSync(join(canonical, name!), "utf8"),
      ) as { status?: string; updateBranch: { outcome: string } };
      assert.equal(saved.status, undefined);
      assert.equal(saved.updateBranch.outcome, "needs-human");
      const comments = readFileSync(join(shared, "comments.log"), "utf8");
      assert.match(comments, /Cancelled before it finished\./u);
      assert.match(comments, new RegExp(`received ${signal}`, "u"));
      assert.match(comments, /Apply `agent:update-branch` again/u);
      assert.doesNotMatch(comments, /needs a person/u);
      assert.equal(
        existsSync(join(shared, "run-record.json")),
        true,
        "the run record was written",
      );
      await assertCanonicalAdmission({
        stateDirectory: canonical,
        selectedTaskId: "review-9",
        repo: "owner/repo",
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
      stopSlowStep(shared);
      rmSync(root, { recursive: true, force: true });
    }
  });

test("SIGINT, then SIGTERM while the cleanup is still running, ends the command once: one close, the lease released", async () => {
  const root = mkdtempSync(join(tmpdir(), "update-branch-signal-"));
  const shared = join(root, "shared");
  const processes: ReturnType<typeof spawn>[] = [];
  try {
    const context = scenario(root);
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({
      "b.txt": "base\n",
      ".factory.json": JSON.stringify({ checks: ["true"] }),
    });
    context.clone();
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator",
    );
    mkdirSync(canonical, { recursive: true });
    mkdirSync(shared);
    writeFileSync(join(shared, "labels.json"), JSON.stringify(["bug"]));
    const proc = spawn(
      process.execPath,
      [
        child,
        "--pr",
        "7",
        "--repo",
        context.checkout,
        "--runner",
        "sandcastle",
        "--claude-token-file",
        "/unused",
      ],
      {
        env: childEnv({
          ...process.env,
          HOME: home,
          UB_SHARED: shared,
          UB_ORIGIN: context.origin,
          UB_BRANCH: PR_BRANCH,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    processes.push(proc);
    let stderr = "";
    proc.stderr.on("data", (chunk) => (stderr += chunk));
    const closed = new Promise<number | null>((resolve) =>
      proc.on("close", resolve),
    );
    await Promise.race([
      waitForFile(join(shared, "checks.started")),
      closed.then((exit) => {
        throw new Error(`the command ended early (${exit}): ${stderr}`);
      }),
    ]);
    proc.kill("SIGINT");
    // The close is held, and still under way when the second signal arrives and is seen.
    await waitForFile(join(shared, "close.log"));
    proc.kill("SIGTERM");
    await waitForFile(join(shared, "signal.SIGTERM"));
    writeFileSync(join(shared, "close.release"), "");
    assert.equal(await closed, 3, stderr);
    assert.equal(readFileSync(join(shared, "close.log"), "utf8"), "closed\n");
    assert.deepEqual(await listLeases(canonical), []);
    assert.deepEqual(
      JSON.parse(readFileSync(join(shared, "labels.json"), "utf8")),
      ["bug", "agent:needs-attention"],
    );
  } finally {
    for (const proc of processes) proc.kill("SIGKILL");
    stopSlowStep(shared);
    rmSync(root, { recursive: true, force: true });
  }
});

// The deadline and the end of the run, in-process through the same command with a mocked clock.
function commandDependencies(
  context: ReturnType<typeof scenario>,
  runChecks: (signal?: AbortSignal, phase?: string) => Promise<unknown>,
  close: () => Promise<unknown> = () => Promise.resolve(),
) {
  const { tracker } = context.dependencies();
  const labels = new Set<string>();
  const identity = { mode: "gh-fallback" as const, login: "operator" };
  const labelTracker = {
    ...tracker,
    lockConversation: () => Promise.resolve("locked" as const),
    readIssueLabels: () => Promise.resolve([...labels]),
    addIssueLabel: ({ label }: { label: string }) => {
      labels.add(label);
      return Promise.resolve({});
    },
    removeIssueLabel: ({ label }: { label: string }) => {
      labels.delete(label);
      return Promise.resolve({});
    },
  };
  return {
    labels,
    dependencies: {
      session: { mode: "gh-fallback", secrets: () => [] } as never,
      createWriters: () => Promise.resolve({ tracker: labelTracker, identity }),
      createActivityTracker: () => ({ tracker: labelTracker, identity }),
      writeRunRecord: () => Promise.resolve(),
      createPhaseRunner: (() =>
        Promise.resolve({
          run: (phase: string, { signal }: { signal?: AbortSignal }) =>
            runChecks(signal, phase),
          close,
        })) as never,
    },
  };
}

async function withCommandScenario(
  body: (context: ReturnType<typeof scenario>, args: string[]) => Promise<void>,
  { conflicting = false }: { conflicting?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "update-branch-command-"));
  const home = process.env.HOME;
  process.env.HOME = join(root, "home");
  mkdirSync(
    join(root, "home", ".local", "share", "software-factory", "coordinator"),
    {
      recursive: true,
    },
  );
  try {
    const context = scenario(root);
    context.onPullRequest({ "a.txt": seedWith(3, "pull request line") });
    context.onBase({
      ...(conflicting
        ? { "a.txt": seedWith(3, "base line") }
        : { "b.txt": "base\n" }),
      ".factory.json": JSON.stringify({ checks: ["true"] }),
    });
    context.clone();
    await body(context, [
      "--pr",
      "7",
      "--repo",
      context.checkout,
      "--runner",
      "sandcastle",
      "--claude-token-file",
      "/unused",
      "--deadline-minutes",
      "1",
    ]);
  } finally {
    process.env.HOME = home;
    rmSync(root, { recursive: true, force: true });
  }
}

const handlers = () => [
  process.listenerCount("SIGINT"),
  process.listenerCount("SIGTERM"),
];

test("the overall deadline stops the command as a signal does, and the handlers are gone when it ends", () =>
  withCommandScenario(async (context, args) => {
    const before = context.remoteHead();
    const baseline = handlers();
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let started!: () => void;
      const checking = new Promise<void>((resolve) => (started = resolve));
      const { dependencies, labels } = commandDependencies(
        context,
        (signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason));
            started();
          }),
      );
      const done = runUpdateBranchCommand(args, dependencies);
      await checking;
      assert.notDeepEqual(handlers(), baseline, "installed while it runs");
      mock.timers.tick(60_000);
      assert.equal(await done, 3);
      assert.equal(context.remoteHead(), before);
      assert.match(context.comments.join("\n"), /Run exceeded its deadline/u);
      assert.deepEqual([...labels], ["agent:needs-attention"]);
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual(handlers(), baseline);
  }));

test("a run that ends on its own leaves no signal handlers or deadline timer behind", () =>
  withCommandScenario(async (context, args) => {
    const baseline = handlers();
    const { dependencies } = commandDependencies(context, () =>
      Promise.resolve({ result: "passed" }),
    );
    assert.equal(await runUpdateBranchCommand(args, dependencies), 0);
    assert.deepEqual(handlers(), baseline);
  }));

// A signal that stops the run while the checks' sandbox closes: the run's end is saved before the close, and a close
// that is not confirmed keeps the lease (ADR 0008). In-process through the command, with the real signal handlers.
function canonicalOf() {
  const home = process.env.HOME;
  assert.ok(home);
  return join(home, ".local", "share", "software-factory", "coordinator");
}

interface SavedRecord {
  kind?: string;
  status?: string;
  cleanupError?: string;
  updateBranch?: { outcome: string };
}

const isSavedRecord = (value: unknown): value is SavedRecord =>
  typeof value === "object" && value !== null;

function savedUpdateBranch(): SavedRecord {
  const directory = canonicalOf();
  for (const name of readdirSync(directory).filter((file) =>
    file.endsWith(".json"),
  )) {
    const saved: unknown = JSON.parse(
      readFileSync(join(directory, name), "utf8"),
    );
    if (isSavedRecord(saved) && saved.kind === "update-branch") return saved;
  }
  throw new Error("no saved update-branch record");
}

/** Runs the command to its checks, sends SIGINT there, and runs `whileClosing` once the sandbox close has begun. */
async function stoppedDuringChecks(
  context: ReturnType<typeof scenario>,
  args: string[],
  close: () => Promise<unknown>,
  whileClosing: () => void = () => {},
) {
  const checking = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const { dependencies } = commandDependencies(
    context,
    (signal) =>
      new Promise((_resolve, reject) => {
        assert.ok(signal);
        signal.addEventListener("abort", () => reject(signal.reason));
        checking.resolve();
      }),
    () => {
      closing.resolve();
      return close();
    },
  );
  const done = runUpdateBranchCommand(args, dependencies);
  await checking.promise;
  process.emit("SIGINT");
  await closing.promise;
  whileClosing();
  return done;
}

test("a signal saves the run's end before the sandbox close begins", () =>
  withCommandScenario(async (context, args) => {
    let atClose: SavedRecord | undefined;
    const code = await stoppedDuringChecks(context, args, () => {
      atClose = savedUpdateBranch();
      return Promise.resolve();
    });
    assert.equal(code, 3);
    assert.equal(
      atClose?.status,
      undefined,
      "the record no longer says running",
    );
    assert.equal(atClose?.updateBranch?.outcome, "needs-human");
    assert.deepEqual(await listLeases(canonicalOf()), []);
  }));

test("a close that fails after a signal keeps the lease with cleanupError", () =>
  withCommandScenario(async (context, args) => {
    const code = await stoppedDuringChecks(context, args, () =>
      Promise.reject(new Error("sandbox termination unconfirmed")),
    );
    assert.equal(code, 3);
    const leases = await listLeases(canonicalOf());
    assert.equal(leases.length, 1);
    assert.match(
      leases[0]?.record?.cleanupError ?? "",
      /sandbox termination unconfirmed/u,
    );
    const saved = savedUpdateBranch();
    assert.equal(saved.updateBranch?.outcome, "needs-human");
    assert.match(saved.cleanupError ?? "", /sandbox termination unconfirmed/u);
  }));

test("a close that times out after a signal keeps the lease with cleanupError", () =>
  withCommandScenario(async (context, args) => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const code = await stoppedDuringChecks(
        context,
        args,
        () => new Promise(() => {}),
        () => mock.timers.tick(CLEANUP_TIMEOUT_MS),
      );
      assert.equal(code, 3);
    } finally {
      mock.timers.reset();
    }
    const leases = await listLeases(canonicalOf());
    assert.equal(leases.length, 1);
    assert.match(
      leases[0]?.record?.cleanupError ?? "",
      /termination is unconfirmed/u,
    );
    assert.match(
      savedUpdateBranch().cleanupError ?? "",
      /termination is unconfirmed/u,
    );
  }));

// The conflict phase's close is the same close: the end is saved first, and a close that is not confirmed keeps the
// lease (ADR 0008). The checks' tests above cover the checks' close; these cover the conflict phase's own.
test("a confirmed close of the conflict phase after a signal saves the end first and releases the lease", () =>
  withCommandScenario(
    async (context, args) => {
      let atClose: SavedRecord | undefined;
      const code = await stoppedDuringChecks(context, args, () => {
        atClose = savedUpdateBranch();
        return Promise.resolve();
      });
      assert.equal(code, 3);
      assert.equal(atClose?.status, undefined, "the end is saved before it");
      assert.equal(atClose?.updateBranch?.outcome, "needs-human");
      assert.deepEqual(await listLeases(canonicalOf()), []);
    },
    { conflicting: true },
  ));

test("a conflict-phase close that fails after a signal keeps the lease with cleanupError", () =>
  withCommandScenario(
    async (context, args) => {
      const code = await stoppedDuringChecks(context, args, () =>
        Promise.reject(new Error("sandbox termination unconfirmed")),
      );
      assert.equal(code, 3);
      const leases = await listLeases(canonicalOf());
      assert.equal(leases.length, 1);
      assert.match(
        leases[0]?.record?.cleanupError ?? "",
        /sandbox termination unconfirmed/u,
      );
      assert.match(
        savedUpdateBranch().cleanupError ?? "",
        /sandbox termination unconfirmed/u,
      );
    },
    { conflicting: true },
  ));

test("a conflict-phase close that times out after a signal keeps the lease with cleanupError", () =>
  withCommandScenario(
    async (context, args) => {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        const code = await stoppedDuringChecks(
          context,
          args,
          () => new Promise(() => {}),
          () => mock.timers.tick(CLEANUP_TIMEOUT_MS),
        );
        assert.equal(code, 3);
      } finally {
        mock.timers.reset();
      }
      const leases = await listLeases(canonicalOf());
      assert.equal(leases.length, 1);
      assert.match(
        leases[0]?.record?.cleanupError ?? "",
        /termination is unconfirmed/u,
      );
    },
    { conflicting: true },
  ));

test("a conflict-phase close that fails with no signal keeps the lease, as the phase's answer does not outrank it", () =>
  withCommandScenario(
    async (context, args) => {
      const { dependencies } = commandDependencies(
        context,
        () =>
          Promise.resolve({
            result: "needs-human",
            file: "a.txt",
            question: "Which line?",
          }),
        () => Promise.reject(new Error("sandbox termination unconfirmed")),
      );
      await runUpdateBranchCommand(args, dependencies);
      const leases = await listLeases(canonicalOf());
      assert.equal(leases.length, 1);
      assert.match(
        leases[0]?.record?.cleanupError ?? "",
        /sandbox termination unconfirmed/u,
      );
      assert.match(
        savedUpdateBranch().cleanupError ?? "",
        /sandbox termination unconfirmed/u,
      );
    },
    { conflicting: true },
  ));
