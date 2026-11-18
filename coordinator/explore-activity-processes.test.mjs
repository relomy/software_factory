// Lease and activity behavior across two actual coordinator processes for Explore, paused by deterministic file
// barriers at accepted investigation, the early outcome save, runner close, the final-end save and final label
// synchronization. Engine, Explore, publication and repair contenders. No live model, GitHub or sleeps.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contentDigest } from "./abandon.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { waitForFile } from "./file-barrier.mjs";

const exploreChild = new URL("./explore-activity-child.mjs", import.meta.url)
  .pathname;
const engineChild = new URL("./activity-process-child.mjs", import.meta.url)
  .pathname;
const LABEL = "agent:in-progress";
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const exists = (path) =>
  access(path).then(
    () => true,
    () => false
  );

async function withFixture(body) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-expl-procs-"))
  );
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
    await writeFile(join(shared, "comments.json"), "[]");
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });
    await symlink(home, join(root, "home-link"));
    const alias = join(
      root,
      "home-link",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    const processes = [];
    const spawnChild = (script, name, args, barriers) => {
      const proc = spawn(process.execPath, [script, ...args], {
        env: {
          ...process.env,
          HOME: home,
          ACTIVITY_SHARED: shared,
          ACTIVITY_NAME: name,
          ACTIVITY_BARRIERS: barriers.join(","),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk));
      proc.stderr.on("data", (chunk) => (stderr += chunk));
      const done = new Promise((resolve) =>
        proc.on("close", (code) => resolve({ code, stdout, stderr }))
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
    const explore = (name, issue, { barriers = [], stateDir } = {}) =>
      spawnChild(
        exploreChild,
        name,
        [
          "explore",
          ...["--repo", source, "--issue", String(issue)],
          ...["--runner", "sandcastle", "--model", "m"],
          ...["--codex-home", codexHome],
          ...(stateDir ? ["--state-dir", stateDir] : []),
        ],
        barriers
      );
    const publish = (name, runId, issue = 9) =>
      spawnChild(
        exploreChild,
        name,
        [
          "publish",
          ...["--repo", source, "--issue", String(issue)],
          ...["--run-id", runId],
        ],
        []
      );
    const repair = (name, taskId) =>
      spawnChild(exploreChild, name, ["repair", "--task-id", taskId], []);
    // The operator's explicit local abandonment, naming the digest `status` would show and the Explore run id.
    const abandon = async (name, taskId) => {
      const raw = await readFile(join(canonical, `${taskId}.json`), "utf8");
      return spawnChild(
        exploreChild,
        name,
        [
          "abandon",
          ...["--task-id", taskId],
          ...["--reason", "coordinator crashed; inspected and stopped"],
          ...["--evidence", "operator-notes/2026-11-15"],
          "--attest-stopped",
          ...["--expected-digest", contentDigest(raw)],
          ...["--expected-run-id", taskId],
        ],
        []
      );
    };
    const engine = (name, issue) =>
      spawnChild(
        engineChild,
        name,
        [
          "run",
          ...["--issue", String(issue), "--repo", source],
          ...["--runner", "sandcastle", "--model", "m"],
          ...["--codex-home", codexHome],
        ],
        []
      );
    try {
      await body({
        root,
        canonical,
        alias,
        explore,
        publish,
        repair,
        abandon,
        engine,
        labels: async () =>
          JSON.parse(await readFile(join(shared, "labels.json"), "utf8")),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
        exploreRecord: async (directory = canonical) => {
          const names = (await readdir(directory)).filter((item) =>
            /^explore-.*\.json$/u.test(item)
          );
          return JSON.parse(await readFile(join(directory, names[0]), "utf8"));
        },
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const point of [
  "accepted",
  "early-save",
  "runner-close",
  "final-save",
  "final-sync",
]) {
  test(
    `engine, Explore, publication and repair contenders fail promptly while an Explore is paused at ${point}, then proceed after release`,
    { timeout: 120_000 },
    () =>
      withFixture(
        async ({
          canonical,
          alias,
          explore,
          publish,
          repair,
          engine,
          labels,
          calls,
          exploreRecord,
        }) => {
          const first = explore("a", 9, { barriers: [point] });
          await first.reached(point);
          // The lease is held through cleanup, the final-end save and the final synchronization.
          assert.equal(await exists(join(canonical, "active-task.lock")), true);
          assert.equal((await labels()).includes(LABEL), true);
          const runId = (await exploreRecord()).taskId;

          const contenders = [
            explore("b0", 9),
            explore("b1", 9, { stateDir: alias }),
            publish("b2", runId),
            repair("b3", runId),
            engine("b4", 8),
          ];
          for (const contender of contenders) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            const result = await contender.done;
            assert.notEqual(result.code, 0);
            assert.match(result.stderr, /single-active-task lease/u);
          }
          assert.equal((await labels()).includes(LABEL), true);
          // Refused commands made no label call.
          assert.equal(
            (await calls()).some(
              (line) => line.startsWith("b") && !line.endsWith("writers")
            ),
            false
          );

          await first.release(point);
          const finished = await first.done;
          assert.equal(finished.code, 0, finished.stderr);
          assert.deepEqual(await labels(), ["bug"]);
          assert.equal(
            await exists(join(canonical, "active-task.lock")),
            false
          );

          // Released: the same commands now proceed.
          const record = await exploreRecord();
          assert.equal(typeof record.finalEndedAt, "string");
          for (const start of [
            () => publish("c0", runId),
            () => repair("c1", runId),
            () => explore("c2", 9),
          ]) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            const result = await start().done;
            assert.equal(result.code, 0, result.stderr);
          }
          assert.deepEqual(await labels(), ["bug"]);
        }
      )
  );
}

test(
  "an unmanaged same-issue investigation overlaps and outlives canonical label removal, with no label effects",
  { timeout: 120_000 },
  () =>
    withFixture(async ({ root, explore, labels, calls }) => {
      const managed = explore("a", 9, { barriers: ["accepted"] });
      await managed.reached("accepted");
      const unmanaged = explore("u", 9, {
        barriers: ["runner-close"],
        stateDir: join(root, "alternate"),
      });
      await unmanaged.reached("runner-close");
      assert.equal((await labels()).includes(LABEL), true);

      await managed.release("accepted");
      assert.equal((await managed.done).code, 0);
      // The canonical label is gone while the unmanaged investigation is still running.
      assert.deepEqual(await labels(), ["bug"]);
      assert.equal(
        (await calls()).some(
          (line) => line.startsWith("u ") && !line.includes("comment")
        ),
        false
      );
      await unmanaged.release("runner-close");
      const finished = await unmanaged.done;
      assert.equal(finished.code, 0, finished.stderr);
      assert.match(finished.stderr, /skipped \(alternate-state-directory/u);
      assert.deepEqual(await labels(), ["bug"]);
    })
);

test(
  "a killed accepted Explore strands its lease; clearing it does not resolve it, explicit abandonment does, and a separate repair converges",
  { timeout: 120_000 },
  () =>
    withFixture(
      async ({
        canonical,
        explore,
        repair,
        abandon,
        engine,
        labels,
        exploreRecord,
      }) => {
        const doomed = explore("doomed", 9, { barriers: ["accepted"] });
        await doomed.reached("accepted");
        doomed.proc.kill("SIGKILL");
        await doomed.done;
        const taskId = (await exploreRecord()).taskId;
        assert.equal((await labels()).includes(LABEL), true);

        // The stranded lease refuses repair and abandonment alike, and nothing clears it.
        for (const refused of [
          await repair("leased-repair", taskId).done,
          await (await abandon("leased-abandon", taskId)).done,
        ]) {
          assert.equal(refused.code, 1);
          assert.match(refused.stderr, /single-active-task lease/u);
        }
        assert.equal(await exists(join(canonical, "active-task.lock")), true);

        // Manual clearance does not resolve it: repair and managed admission refuse the unresolved record.
        await rm(join(canonical, "active-task.lock"));
        assert.match(
          (await repair("unresolved", taskId).done).stderr,
          /without trustworthy final-end evidence/u
        );
        assert.match(
          (await engine("blocked", 8).done).stderr,
          /Explore record without trustworthy final-end evidence/u
        );
        assert.equal((await labels()).includes(LABEL), true);

        // Abandonment alone leaves the label; the repair is a separate, later request.
        const retired = await (await abandon("retire", taskId)).done;
        assert.equal(retired.code, 0, retired.stderr);
        assert.equal((await labels()).includes(LABEL), true);
        const record = await exploreRecord();
        assert.equal(record.terminationReason, "interrupted");
        assert.equal(record.finalEndedAt, undefined);

        const converged = await repair("converge", taskId).done;
        assert.equal(converged.code, 0, converged.stderr);
        assert.equal(JSON.parse(converged.stdout).status, "confirmed");
        assert.deepEqual(await labels(), ["bug"]);
        const after = await exploreRecord();
        assert.equal(after.events.at(-1).basis, "operator-abandonment");
        assert.equal(after.finalEndedAt, undefined);

        // New managed work is admitted once the abandoned record is resolved.
        const next = await explore("next", 9).done;
        assert.equal(next.code, 0, next.stderr);
      }
    )
);
