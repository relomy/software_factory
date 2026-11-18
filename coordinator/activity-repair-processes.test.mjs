// Repair lease contention across two actual coordinator processes, paused by deterministic file barriers (never a
// timing sleep as proof): repair against execution, against publication, a killed accepted execution with a
// stranded lease, and old ended A against crashed B. No live model, GitHub or the real home directory.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contentDigest } from "./abandon.mjs";
import { executionRun } from "./execution-run.mjs";
import { waitForFile } from "./file-barrier.mjs";

const repairChild = new URL("./activity-repair-child.mjs", import.meta.url)
  .pathname;
const runChild = new URL("./activity-process-child.mjs", import.meta.url)
  .pathname;
const LABEL = "agent:in-progress";
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const exists = (path) =>
  access(path).then(
    () => true,
    () => false
  );

async function withFixture(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-repair-procs-"))
  );
  const processes = [];
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    const shared = join(root, "shared");
    await mkdir(shared);
    await writeFile(join(shared, "labels.json"), JSON.stringify(["bug"]));
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });

    // `script` is the child file, `args` its arguments; `env` adds the scenario (task, barriers, failing removal).
    const start = (name, script, args, { barriers = [], env = {} } = {}) => {
      const proc = spawn(process.execPath, [script, ...args], {
        env: {
          ...process.env,
          HOME: home,
          ACTIVITY_SHARED: shared,
          ACTIVITY_NAME: name,
          ACTIVITY_BARRIERS: barriers.join(","),
          ACTIVITY_SOURCE: source,
          ACTIVITY_START: git(source, "rev-parse", "main"),
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk));
      proc.stderr.on("data", (chunk) => (stderr += chunk));
      const done = new Promise((resolve) =>
        proc.on("close", (code, signal) =>
          resolve({ code, signal, stdout, stderr })
        )
      );
      processes.push(proc);
      return {
        proc,
        done,
        reached: (point) =>
          waitForFile(join(shared, `${name}.${point}.reached`)),
        release: (point) =>
          writeFile(join(shared, `${name}.${point}.release`), ""),
      };
    };
    const engine = (name, task, options = {}) =>
      start(name, repairChild, ["engine"], {
        ...options,
        env: { ACTIVITY_TASK: task, ...options.env },
      });
    const resume = (name, task, options = {}) =>
      start(name, repairChild, ["resume"], {
        ...options,
        env: { ACTIVITY_TASK: task, ...options.env },
      });
    const repair = (name, task, options = {}) =>
      start(name, repairChild, ["repair", "--task-id", task], options);
    // The operator's explicit local abandonment, naming the digest and run identity `status` would show.
    const abandon = async (name, task, options = {}) => {
      const raw = await readFile(join(canonical, `${task}.json`), "utf8");
      const { runId } = executionRun(JSON.parse(raw), task);
      return start(
        name,
        repairChild,
        [
          "abandon",
          ...["--task-id", task],
          ...["--reason", "coordinator crashed; inspected and stopped"],
          ...["--evidence", "operator-notes/2026-11-15"],
          "--attest-stopped",
          ...["--expected-digest", contentDigest(raw)],
          ...(runId ? ["--expected-run-id", runId] : []),
        ],
        options
      );
    };
    try {
      await body({
        root,
        shared,
        canonical,
        source,
        start,
        engine,
        resume,
        repair,
        abandon,
        labels: async () =>
          JSON.parse(await readFile(join(shared, "labels.json"), "utf8")),
        setLabels: (labels) =>
          writeFile(join(shared, "labels.json"), JSON.stringify(labels)),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
        saved: async (task) =>
          JSON.parse(await readFile(join(canonical, `${task}.json`), "utf8")),
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const STALE = { env: { ACTIVITY_FAIL_REMOVE: "1" } };

// An ended execution whose label removal failed: the stale-label case repair exists for.
async function staleEnded(fixture, task = "task-a") {
  const ended = await fixture.engine(`ended-${task}`, task, STALE).done;
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal((await fixture.labels()).includes(LABEL), true);
}

test(
  "repair fails promptly while an execution holds the lease, then repairs once it is released",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, labels, canonical } = fixture;
      const running = engine("run", "task-r", { barriers: ["implementation"] });
      await running.reached("implementation");
      const first = await repair("early", "task-r").done;
      assert.equal(first.code, 1);
      assert.match(first.stderr, /single-active-task lease/);
      assert.equal((await labels()).includes(LABEL), true);

      await running.release("implementation");
      assert.equal((await running.done).code, 0);
      // The execution's own finalization already removed the label: repair is a verified no-op.
      const later = await repair("late", "task-r").done;
      assert.equal(later.code, 0, later.stderr);
      assert.equal(JSON.parse(later.stdout).status, "unchanged");
      assert.deepEqual(await labels(), ["bug"]);
      assert.equal(await exists(join(canonical, "active-task.lock")), false);
    })
);

test(
  "a repair holding the lease makes a competing execution fail promptly, with no phase run",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, labels, calls } = fixture;
      await staleEnded(fixture, "task-a");
      const repairing = repair("fix", "task-a", { barriers: ["remove"] });
      await repairing.reached("remove");

      const competing = await engine("compete", "task-b").done;
      assert.notEqual(competing.code, 0);
      assert.match(competing.stderr, /single-active-task lease/);
      assert.equal(
        (await calls()).some((line) => line.startsWith("compete")),
        false
      );

      await repairing.release("remove");
      const result = await repairing.done;
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await labels(), ["bug"]);
      assert.equal((await engine("after", "task-b").done).code, 0);
    })
);

test(
  "repair and publication contend for the same lease: repair fails promptly while a report is being published",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { start, repair, labels, source, root } = fixture;
      await staleEnded(fixture, "task-a");
      const publishing = start(
        "publish",
        runChild,
        [
          "run",
          "--issue",
          "9",
          "--repo",
          source,
          "--runner",
          "sandcastle",
          "--model",
          "m",
          "--codex-home",
          join(root, "codex-home"),
        ],
        { barriers: ["terminal-save"] }
      );
      // The direct run is refused while task-a's stale label is the only leftover; its record is ended, so it runs.
      await publishing.reached("terminal-save");
      const refused = await repair("fix", "task-a").done;
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /single-active-task lease/);

      await publishing.release("terminal-save");
      assert.equal((await publishing.done).code, 0);
      const converged = await repair("fix-later", "task-a").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.equal(JSON.parse(converged.stdout).status, "unchanged");
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "a killed accepted execution strands its lease; clearing it by hand does not resolve unresolved work, a supported resume does",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, resume, repair, labels, canonical } = fixture;
      const doomed = engine("doomed", "task-k", { barriers: ["checks"] });
      await doomed.reached("checks");
      doomed.proc.kill("SIGKILL");
      assert.equal((await doomed.done).signal, "SIGKILL");
      assert.equal(await exists(join(canonical, "active-task.lock")), true);
      assert.equal((await labels()).includes(LABEL), true);

      // The stranded lease refuses repair and is never cleared by it.
      const leased = await repair("leased", "task-k").done;
      assert.equal(leased.code, 1);
      assert.match(leased.stderr, /single-active-task lease/);
      assert.equal(await exists(join(canonical, "active-task.lock")), true);

      // Simulated operator inspection and manual clearance.
      await rm(join(canonical, "active-task.lock"));
      const unresolved = await repair("unresolved", "task-k").done;
      assert.equal(unresolved.code, 1);
      assert.match(unresolved.stderr, /has not ended/);
      // Unrelated managed admission is blocked by the same saved work.
      const blocked = await engine("blocked", "task-other").done;
      assert.notEqual(blocked.code, 0);
      assert.match(blocked.stderr, /unresolved running execution/);
      assert.equal((await labels()).includes(LABEL), true);

      // A supported recovery under existing guards ends the work safely; its own label removal fails.
      const resumed = await resume("resume", "task-k", STALE).done;
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.equal((await fixture.saved("task-k")).status, "human-review");
      assert.equal((await labels()).includes(LABEL), true);

      const converged = await repair("converge", "task-k").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.equal(JSON.parse(converged.stdout).status, "confirmed");
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "old ended A cannot clear its label while B holds the lease or after B crashes and the lease is cleared by hand",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, resume, repair, labels, canonical } = fixture;
      await staleEnded(fixture, "task-a");
      const newer = engine("b", "task-b", { barriers: ["checks"] });
      await newer.reached("checks");
      // B's lease exists: A's repair fails promptly and the label stays.
      const leased = await repair("a-leased", "task-a").done;
      assert.equal(leased.code, 1);
      assert.match(leased.stderr, /single-active-task lease/);

      newer.proc.kill("SIGKILL");
      await newer.done;
      await rm(join(canonical, "active-task.lock"));
      // B's persisted unresolved record still blocks the removal.
      const blocked = await repair("a-blocked", "task-a").done;
      assert.equal(blocked.code, 1);
      assert.match(
        blocked.stderr,
        /task-b.json is an unresolved running execution/
      );
      assert.equal((await labels()).includes(LABEL), true);

      // After B is supportedly ended, A's repair converges from current facts.
      assert.equal((await resume("b-resume", "task-b").done).code, 0);
      const converged = await repair("a-converge", "task-a").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "crash, stranded lease, manual clearance, explicit abandonment, then a separately requested repair converges; abandonment never touches the label",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, abandon, labels, canonical, saved } = fixture;
      const doomed = engine("doomed", "task-k", { barriers: ["checks"] });
      await doomed.reached("checks");
      doomed.proc.kill("SIGKILL");
      await doomed.done;
      assert.equal((await labels()).includes(LABEL), true);

      // The stranded lease refuses both repair and abandonment, and neither clears it.
      for (const refused of [
        await repair("leased-repair", "task-k").done,
        await (await abandon("leased-abandon", "task-k")).done,
      ]) {
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /single-active-task lease/);
      }
      assert.equal(await exists(join(canonical, "active-task.lock")), true);

      // Manual clearance does not resolve the unresolved record: repair and managed admission still refuse.
      await rm(join(canonical, "active-task.lock"));
      assert.match(
        (await repair("unresolved", "task-k").done).stderr,
        /has not ended/
      );
      assert.match(
        (await engine("blocked", "task-other").done).stderr,
        /unresolved running execution/
      );

      // Explicit local abandonment: the label is untouched and nothing else is admitted or repaired by it.
      const retired = await (await abandon("retire", "task-k")).done;
      assert.equal(retired.code, 0, retired.stderr);
      assert.equal((await labels()).includes(LABEL), true);
      assert.equal((await saved("task-k")).status, "failed");
      assert.equal(await exists(join(canonical, "active-task.lock")), false);

      // A repair holding the lease makes a competing managed execution fail promptly, with no phase run.
      const repairing = repair("fix", "task-k", { barriers: ["remove"] });
      await repairing.reached("remove");
      const contender = await engine("compete", "task-other").done;
      assert.notEqual(contender.code, 0);
      assert.match(contender.stderr, /single-active-task lease/);
      await repairing.release("remove");
      const converged = await repairing.done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.equal(JSON.parse(converged.stdout).status, "confirmed");
      assert.deepEqual(await labels(), ["bug"]);
      const record = await saved("task-k");
      assert.equal(record.events.at(-1).basis, "operator-abandonment");

      // Alternate same-issue work and new managed admission both proceed afterwards.
      assert.equal((await engine("after", "task-other").done).code, 0);
    })
);

test(
  "old abandoned A cannot clear the label while B holds the lease or after B crashes; it converges once B is resolved",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { engine, repair, abandon, labels, canonical } = fixture;
      const first = engine("a", "task-a", { barriers: ["checks"] });
      await first.reached("checks");
      first.proc.kill("SIGKILL");
      await first.done;
      await rm(join(canonical, "active-task.lock"));
      assert.equal((await (await abandon("abandon-a", "task-a")).done).code, 0);

      const newer = engine("b", "task-b", { barriers: ["checks"] });
      await newer.reached("checks");
      const leased = await repair("a-leased", "task-a").done;
      assert.equal(leased.code, 1);
      assert.match(leased.stderr, /single-active-task lease/);

      newer.proc.kill("SIGKILL");
      await newer.done;
      await rm(join(canonical, "active-task.lock"));
      const blocked = await repair("a-blocked", "task-a").done;
      assert.equal(blocked.code, 1);
      assert.match(
        blocked.stderr,
        /task-b.json is an unresolved running execution/
      );
      assert.equal((await labels()).includes(LABEL), true);

      // Abandoning one record preserves the other: B stays unresolved until it is resolved on its own.
      assert.equal((await (await abandon("abandon-b", "task-b")).done).code, 0);
      const converged = await repair("a-converge", "task-a").done;
      assert.equal(converged.code, 0, converged.stderr);
      assert.deepEqual(await labels(), ["bug"]);
    })
);
