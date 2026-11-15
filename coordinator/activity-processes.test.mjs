// Lease and activity behavior across two actual coordinator processes, paused by deterministic file barriers at
// accepted execution, terminal save, runner close and final synchronization. No live model, GitHub or sleeps.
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
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const child = new URL("./activity-process-child.mjs", import.meta.url).pathname;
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

async function waitForFile(path) {
  while (!(await exists(path)))
    await new Promise((resolve) => setTimeout(resolve, 10));
}

async function withFixture(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-procs-")));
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
    // An alias of the canonical directory through an ancestor symlink and a parent traversal.
    await symlink(home, join(root, "home-link"));
    const aliases = [
      join(
        root,
        "home-link",
        ".local",
        "share",
        "software-factory",
        "coordinator"
      ),
      join(canonical, "..", "coordinator"),
    ];
    const processes = [];
    const start = (name, issue, { barriers = [], stateDir } = {}) => {
      const proc = spawn(
        process.execPath,
        [
          child,
          "run",
          "--issue",
          String(issue),
          "--repo",
          source,
          "--runner",
          "sandcastle",
          "--model",
          "m",
          "--codex-home",
          codexHome,
          ...(stateDir ? ["--state-dir", stateDir] : []),
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            ACTIVITY_SHARED: shared,
            ACTIVITY_NAME: name,
            ACTIVITY_BARRIERS: barriers.join(","),
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk));
      proc.stderr.on("data", (chunk) => (stderr += chunk));
      const done = new Promise((resolve) =>
        proc.on("close", (code) => resolve({ code, stdout, stderr }))
      );
      processes.push(proc);
      return {
        done,
        reached: (point) =>
          waitForFile(join(shared, `${name}.${point}.reached`)),
        release: (point) =>
          writeFile(join(shared, `${name}.${point}.release`), ""),
      };
    };
    try {
      await body({
        root,
        shared,
        canonical,
        aliases,
        start,
        labels: async () =>
          JSON.parse(await readFile(join(shared, "labels.json"), "utf8")),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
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
  "terminal-save",
  "runner-close",
  "final-sync",
]) {
  test(
    `a second engine command through canonical aliases fails promptly while the first is paused at ${point}, then succeeds after release`,
    { timeout: 120_000 },
    () =>
      withFixture(async ({ canonical, aliases, start, labels, calls }) => {
        const first = start("a", 7, { barriers: [point] });
        await first.reached(point);
        // The lease is held through cleanup and the final synchronization.
        assert.equal(await exists(join(canonical, "active-task.lock")), true);
        assert.equal((await labels()).includes(LABEL), true);

        for (const [index, alias] of [undefined, ...aliases].entries()) {
          const second = start(`b${index}`, 8 + index, { stateDir: alias });
          const result = await second.done;
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /single-active-task lease/);
        }
        assert.equal((await labels()).includes(LABEL), true);
        // The refused commands made no label call (their writers are built before the lease, as before).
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
        assert.equal(await exists(join(canonical, "active-task.lock")), false);

        const later = await start("c", 9).done;
        assert.equal(later.code, 0, later.stderr);
        assert.deepEqual(await labels(), ["bug"]);
      })
  );
}

test(
  "an unmanaged same-issue run executes concurrently and finishes after canonical label removal, with no label effects",
  { timeout: 120_000 },
  () =>
    withFixture(async ({ root, start, labels, calls }) => {
      const managed = start("a", 7, { barriers: ["accepted"] });
      await managed.reached("accepted");
      const unmanaged = start("u", 7, {
        barriers: ["runner-close"],
        stateDir: join(root, "alternate"),
      });
      await unmanaged.reached("runner-close");
      assert.equal((await labels()).includes(LABEL), true);

      await managed.release("accepted");
      assert.equal((await managed.done).code, 0);
      assert.deepEqual(await labels(), ["bug"]);

      // Still running after the canonical label ended.
      await unmanaged.release("runner-close");
      const result = await unmanaged.done;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /skipped \(alternate-state-directory/);
      assert.equal(
        (await calls()).some(
          (line) => line.startsWith("u ") && !line.endsWith("writers")
        ),
        false
      );
    })
);
