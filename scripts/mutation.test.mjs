import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { gitChildEnv } from "../coordinator/git-env.mjs";
import {
  selectSnapshot,
  exportSnapshot,
  assessReport,
  runMutation,
} from "./mutation.mjs";

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "mutation-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      env: gitChildEnv(),
      encoding: "utf8",
    });
  git("init", "-q");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "Fixture");
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/value.mjs"), "export const value = 1;\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  return { root, git };
}

test("staged snapshot preserves partial staging, tests and source git state", async (t) => {
  const { root, git } = repository(t);
  writeFileSync(join(root, "scripts/value.mjs"), "export const value = 2;\n");
  writeFileSync(join(root, "scripts/value.test.mjs"), "staged test\n");
  git("add", ".");
  writeFileSync(join(root, "scripts/value.mjs"), "unstaged\n");
  writeFileSync(join(root, "scripts/untracked.mjs"), "untracked\n");
  const before = git("status", "--porcelain=v1");
  const refs = git("show-ref");
  const indexPath = join(root, git("rev-parse", "--git-path", "index").trim());
  const indexBefore = readFileSync(indexPath);
  const selected = selectSnapshot(root, { mode: "staged" });
  assert.deepEqual(selected.files, ["scripts/value.mjs"]);
  const destination = join(root, "export");
  await exportSnapshot(root, selected, destination);
  assert.equal(
    readFileSync(join(destination, "scripts/value.mjs"), "utf8"),
    "export const value = 2;\n"
  );
  assert.equal(
    readFileSync(join(destination, "scripts/value.test.mjs"), "utf8"),
    "staged test\n"
  );
  assert.equal(existsSync(join(destination, "scripts/untracked.mjs")), false);
  rmSync(destination, { recursive: true });
  assert.deepEqual(readFileSync(indexPath), indexBefore);
  assert.equal(git("status", "--porcelain=v1"), before);
  assert.equal(git("show-ref"), refs);
  assert.equal(
    git("diff", "--cached", "--name-only").trim().split("\n").length,
    2
  );
});

test("diff uses pinned head and merge base, handles rename, deletion and unusual names", (t) => {
  const { root, git } = repository(t);
  const base = git("rev-parse", "HEAD").trim();
  git("mv", "scripts/value.mjs", "scripts/renamed [x]\nfile.mjs");
  writeFileSync(join(root, "scripts/ignored.test.mjs"), "test\n");
  mkdirSync(join(root, "scripts/test-support"));
  writeFileSync(join(root, "scripts/test-support/helper.mjs"), "fixture\n");
  git("add", ".");
  git("commit", "-qm", "rename");
  const head = git("rev-parse", "HEAD").trim();
  git("rm", "scripts/renamed [x]\nfile.mjs");
  git("commit", "-qm", "delete");
  assert.deepEqual(selectSnapshot(root, { mode: "diff", base, head }).files, [
    "scripts/renamed [x]\nfile.mjs",
  ]);
  assert.deepEqual(
    selectSnapshot(root, { mode: "diff", base, head: "HEAD" }).files,
    []
  );
  assert.deepEqual(selectSnapshot(root, { mode: "staged" }).files, []);
  assert.throws(() => selectSnapshot(root, { mode: "diff", head }), /base/);
  git("checkout", "-qb", "diverged", base);
  writeFileSync(join(root, "scripts/base-only.mjs"), "base only\n");
  git("add", ".");
  writeFileSync(
    join(root, "scripts/renamed [x]\nfile.mjs"),
    "export const value = 1;\n"
  );
  git("add", ".");
  git("commit", "-qm", "diverge");
  assert.equal(
    selectSnapshot(root, { mode: "diff", base: "HEAD", head }).comparisonBase,
    base
  );
  assert.deepEqual(
    selectSnapshot(root, {
      mode: "diff",
      base: "HEAD",
      head,
      comparison: "direct",
    }).files,
    []
  );
});

test("score counts only kills and fails closed on invalid, timeout and infrastructure outcomes", () => {
  const report = (...statuses) => ({
    files: {
      "scripts/a.mjs": { mutants: statuses.map((status) => ({ status })) },
    },
  });
  assert.equal(assessReport(report("Killed")).passed, true);
  for (const status of [
    "Survived",
    "NoCoverage",
    "Timeout",
    "CompileError",
    "RuntimeError",
    "Pending",
  ]) {
    const result = assessReport(report("Killed", status));
    assert.equal(result.passed, false, status);
    assert.equal(result.killed, 1);
    assert.equal(result.score, 50);
  }
  assert.equal(assessReport(report()).passed, false);
  assert.equal(
    assessReport(report("Killed", "Killed", "Killed", "Killed", "Survived"))
      .passed,
    true
  );
  for (const status of ["Timeout", "CompileError", "RuntimeError", "Pending"]) {
    const result = assessReport(
      report("Killed", "Killed", "Killed", "Killed", status)
    );
    assert.equal(result.score, 80);
    assert.equal(result.passed, false, status);
  }
});

test("staged renames select the destination and staged deletions select nothing", (t) => {
  const { root, git } = repository(t);
  git("mv", "scripts/value.mjs", "scripts/renamed.mjs");
  assert.deepEqual(selectSnapshot(root, { mode: "staged" }).files, [
    "scripts/renamed.mjs",
  ]);
  git("rm", "-f", "scripts/renamed.mjs");
  assert.deepEqual(selectSnapshot(root, { mode: "staged" }).files, []);
  assert.throws(() => selectSnapshot(root, { mode: "unknown" }), /explicitly/);
  assert.throws(
    () =>
      selectSnapshot(root, {
        mode: "diff",
        base: "HEAD",
        head: "HEAD",
        comparison: "unknown",
      }),
    /comparison/
  );
});

test("snapshot rejects symlinks and reports cannot write into the source through aliases", async (t) => {
  const { root, git } = repository(t);
  symlinkSync("value.mjs", join(root, "scripts/link.mjs"));
  git("add", ".");
  const selection = selectSnapshot(root, { mode: "staged" });
  await assert.rejects(
    exportSnapshot(root, selection, join(root, "export")),
    /Unsupported snapshot entry/
  );
  await assert.rejects(
    runMutation({ root, selection, output: join(root, "report") }),
    /outside/
  );
  const alias = mkdtempSync(join(tmpdir(), "mutation-alias-"));
  t.after(() => rmSync(alias, { recursive: true, force: true }));
  symlinkSync(root, join(alias, "source"));
  await assert.rejects(
    runMutation({ root, selection, output: join(alias, "source/report") }),
    /outside/
  );
  writeFileSync(join(alias, "existing"), "retain me");
  await assert.rejects(
    runMutation({ root, selection, output: alias }),
    /empty/
  );
  assert.equal(readFileSync(join(alias, "existing"), "utf8"), "retain me");
});

test(
  "real ESM mutants survive weak tests, die with assertions, and stop on a failing baseline",
  { timeout: 120_000 },
  async (t) => {
    const { root, git } = repository(t);
    const output = mkdtempSync(join(tmpdir(), "mutation-evidence-"));
    t.after(() => rmSync(output, { recursive: true, force: true }));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        scripts: {
          "test:unit": "node --test --test-reporter=tap scripts/*.test.mjs",
        },
      })
    );
    writeFileSync(
      join(root, "scripts/value.mjs"),
      "export const positive = (n) => n > 0;\n"
    );
    const testPath = join(root, "scripts/value.test.mjs");
    writeFileSync(
      testPath,
      'import { positive } from "./value.mjs";\nimport { test } from "node:test";\ntest("weak", () => { positive(1); });\n'
    );
    git("add", ".");
    const before = git("diff", "--cached");
    const refs = git("show-ref");
    writeFileSync(testPath, "unstaged test must not execute\n");
    writeFileSync(
      join(root, "scripts/untracked.test.mjs"),
      "untracked test must not execute\n"
    );
    const weak = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "weak"),
    });
    assert.equal(weak.status, "failed", JSON.stringify(weak));
    assert.ok(weak.survived > 0);
    assert.ok(weak.baselineMs >= 0 && weak.baselineMs <= weak.elapsedMs);
    assert.ok(weak.elapsedMs < 120_000);
    assert.equal(weak.concurrency >= 1 && weak.concurrency <= 4, true);
    assert.equal(git("diff", "--cached"), before);
    assert.equal(git("show-ref"), refs);
    rmSync(join(root, "scripts/untracked.test.mjs"));
    writeFileSync(
      testPath,
      'import { positive } from "./value.mjs";\nimport { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("strong", () => { assert.equal(positive(0), false); assert.equal(positive(-1), false); assert.equal(positive(1), true); });\n'
    );
    git("add", ".");
    const strong = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "strong"),
    });
    assert.equal(strong.status, "passed", JSON.stringify(strong));
    assert.ok(strong.killed > 0);
    git("commit", "-qm", "strong fixture");
    const head = git("rev-parse", "HEAD").trim();
    const base = git("rev-parse", "HEAD^").trim();
    writeFileSync(testPath, "unstaged test must not execute\n");
    const diff = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "diff", base, head }),
      output: join(output, "diff"),
    });
    assert.equal(diff.status, "passed", JSON.stringify(diff));
    assert.equal(diff.assessedCommit, head);
    assert.equal(diff.comparisonBase, base);
    assert.deepEqual(diff.files, ["scripts/value.mjs"]);
    assert.deepEqual(
      JSON.parse(readFileSync(join(output, "diff/summary.json"), "utf8")),
      diff
    );
    assert.equal(git("diff", "--cached"), "");
    writeFileSync(testPath, git("show", "HEAD:scripts/value.test.mjs"));
    writeFileSync(
      join(root, "scripts/value.mjs"),
      "export const positive = (n) => n > 0;\nexport const unused = (n) => n === 7;\n"
    );
    git("add", ".");
    const uncovered = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "uncovered"),
    });
    assert.equal(uncovered.status, "failed", JSON.stringify(uncovered));
    assert.ok(uncovered.uncovered > 0);
    writeFileSync(
      testPath,
      'import { test } from "node:test";\ntest("broken", () => { throw new Error("original failure"); });\n'
    );
    git("add", ".");
    const failed = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "baseline-failure"),
    });
    assert.equal(failed.status, "error");
    assert.match(failed.message, /Clean test baseline failed/);
    assert.equal(
      existsSync(join(output, "baseline-failure", "mutation.log")),
      false
    );
    for (const body of [
      'import { test } from "node:test"; test.skip("all skipped", () => {});',
      'console.log("not a test run");',
      'throw new Error("runner infrastructure failure");',
    ]) {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          scripts: {
            "test:unit": "node --test-reporter=tap scripts/value.test.mjs",
          },
        })
      );
      writeFileSync(testPath, body);
      git("add", ".");
      // oxlint-disable-next-line no-await-in-loop -- each case stages a different baseline in the same fixture repository.
      const result = await runMutation({
        root,
        selection: selectSnapshot(root, { mode: "staged" }),
        output: join(output, `invalid-${body.length}`),
      });
      assert.equal(result.status, "error", JSON.stringify(result));
      assert.match(result.message, /Clean test baseline failed/);
    }
  }
);

test("empty production selection reports no targets without running a baseline", async (t) => {
  const { root, git } = repository(t);
  writeFileSync(join(root, "README.md"), "documentation");
  git("add", ".");
  const output = mkdtempSync(join(tmpdir(), "mutation-empty-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const result = await runMutation({
    root,
    selection: selectSnapshot(root, { mode: "staged" }),
    output,
  });
  assert.equal(result.status, "no-targets");
  assert.equal(result.baselineMs, undefined);
  assert.match(
    readFileSync(join(output, "summary.md"), "utf8"),
    /No production mutation targets/
  );
});

test("shallow diff selection refuses incomplete history with fetch guidance", (t) => {
  const { root, git } = repository(t);
  const shallow = join(root, "shallow");
  git("clone", "-q", "--depth=1", pathToFileURL(root).href, shallow);
  assert.throws(
    () => selectSnapshot(shallow, { mode: "diff", base: "HEAD", head: "HEAD" }),
    /full history.*unshallow/
  );
});

test(
  "Stryker treats glob metacharacters and newlines in filenames literally",
  { timeout: 30_000 },
  async (t) => {
    const { root, git } = repository(t);
    const filename = "scripts/odd [x]*?\nfile.mjs";
    writeFileSync(
      join(root, filename),
      "export const positive = (n) => n > 0;\n"
    );
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        scripts: {
          "test:unit": "node --test --test-reporter=tap scripts/*.test.mjs",
        },
      })
    );
    writeFileSync(
      join(root, "scripts/odd.test.mjs"),
      `import { positive } from ${JSON.stringify("./" + encodeURIComponent(filename.slice(8)))};\nimport { test } from "node:test";\ntest("weak", () => { positive(1); });\n`
    );
    git("add", ".");
    const output = mkdtempSync(join(tmpdir(), "mutation-filename-"));
    t.after(() => rmSync(output, { recursive: true, force: true }));
    const result = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output,
    });
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.ok(result.survived > 0);
    assert.deepEqual(
      Object.keys(
        JSON.parse(readFileSync(join(output, "mutations.json"), "utf8")).files
      ),
      [filename]
    );
  }
);

test("native runner stops a mutant at the first failing covering test file", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mutation-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const body = (assertion) =>
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("t", () => { ${assertion} });\n`;
  const alive = 'assert.ok(!process.env.__STRYKER_ACTIVE_MUTANT__, "killed");';
  writeFileSync(join(root, "scripts/a.test.mjs"), body(alive));
  writeFileSync(join(root, "scripts/b.test.mjs"), body(alive));
  writeFileSync(join(root, "scripts/c.test.mjs"), body("assert.ok(true);"));
  const { NativeNodeRunner } = await import("./mutation-node-runner.mjs");
  let spawned = 0;
  const runner = new NativeNodeRunner({
    root,
    spawnProcess: (...args) => {
      spawned++;
      return spawn(...args);
    },
  });
  await runner.init();
  const dry = await runner.dryRun();
  assert.equal(dry.status, "complete", JSON.stringify(dry));
  assert.equal(dry.tests.length, 3);
  const all = dry.tests.map((item) => item.fileName);
  all.forEach((file, index) => runner.durations.set(file, index));
  all.sort();
  runner.durations.set(all[0], 0);
  runner.durations.set(all[1], 1);
  runner.durations.set(all[2], 2);
  spawned = 0;
  const result = await runner.mutantRun({
    activeMutant: { id: "1" },
    testFilter: all,
  });
  assert.equal(result.status, "killed", JSON.stringify(result));
  assert.equal(spawned, 1);
  const survived = await runner.mutantRun({
    activeMutant: { id: "1" },
    testFilter: all.filter((file) => file.endsWith("c.test.mjs")),
  });
  assert.equal(survived.status, "survived", JSON.stringify(survived));
});

function sleepingFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "mutation-orphan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const pidFile = join(root, "pid");
  writeFileSync(
    join(root, "scripts/sleep.test.mjs"),
    `import { test } from "node:test";\nimport { writeFileSync } from "node:fs";\ntest("sleep", async () => { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise((done) => setTimeout(done, 60000)); });\n`
  );
  return { root, pidFile };
}

async function until(condition, milliseconds) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- polling for an external process.
    if (condition()) return true;
    // oxlint-disable-next-line no-await-in-loop -- polling for an external process.
    await new Promise((done) => setTimeout(done, 50));
  }
  return condition();
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test(
  "disposing the native runner kills its running test processes",
  { timeout: 30_000 },
  async (t) => {
    const { root, pidFile } = sleepingFixture(t);
    const { NativeNodeRunner } = await import("./mutation-node-runner.mjs");
    const runner = new NativeNodeRunner({ root, spawnProcess: spawn });
    await runner.init();
    const running = runner.dryRun();
    assert.equal(await until(() => existsSync(pidFile), 10_000), true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(alive(pid), true);
    await runner.dispose();
    assert.equal(
      await until(() => !alive(pid), 5000),
      true,
      "test process survived dispose"
    );
    assert.equal((await running).status, "error");
  }
);

test(
  "native test processes exit when a SIGKILLed runner cannot clean up",
  { timeout: 30_000 },
  async (t) => {
    const { root, pidFile } = sleepingFixture(t);
    const host = join(root, "host.mjs");
    const runnerUrl = new URL("./mutation-node-runner.mjs", import.meta.url)
      .href;
    writeFileSync(
      host,
      `import { spawn } from "node:child_process";\nimport { NativeNodeRunner } from ${JSON.stringify(runnerUrl)};\nconst runner = new NativeNodeRunner({ root: ${JSON.stringify(root)}, spawnProcess: spawn });\nawait runner.init();\nrunner.dryRun();\n`
    );
    const child = spawn(process.execPath, [host], { stdio: "ignore" });
    t.after(() => child.kill("SIGKILL"));
    assert.equal(await until(() => existsSync(pidFile), 10_000), true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(alive(pid), true);
    child.kill("SIGKILL");
    assert.equal(
      await until(() => !alive(pid), 8000),
      true,
      "orphaned test process survived"
    );
  }
);
