import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../coordinator/git-env.mjs";
import {
  assertIndexUnchanged,
  command as rawCommand,
  evaluate as rawEvaluate,
  existingAncestor,
  exportSnapshot,
  isEntryPoint,
  main as rawMain,
  remainingMilliseconds,
  runMutation as rawRunMutation,
  selectSnapshot,
  workerCount,
} from "./mutation.mjs";

// A mutant that hangs the code under test must fail an assertion here: a hung
// promise would end as a cancelled test or a Stryker timeout, neither of which
// is credited as a kill.
// After the first hang every later call fails at once, so a hung mutant costs
// one bound, not one per test.
let hung = false;
function bounded(operation, milliseconds = 2000) {
  return (...args) => {
    if (hung) return Promise.reject(new Error("an earlier call hung"));
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        hung = true;
        reject(new Error(`hung after ${milliseconds}ms`));
      }, milliseconds);
    });
    return Promise.race([operation(...args), deadline]).finally(() =>
      clearTimeout(timer)
    );
  };
}
const command = bounded(rawCommand);
const evaluate = bounded(rawEvaluate);
const main = bounded(rawMain);
const runMutation = bounded(rawRunMutation, 6000);

// A hung command must fail its test, not hang it: every await is bounded.
const quick = { timeout: 8000 };

function directory(t, prefix = "mutation-orchestration-") {
  const path = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function repository(t) {
  const root = directory(t);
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

test(
  "command logs output, keeps only the last megabyte and resolves on success",
  quick,
  async (t) => {
    const dir = directory(t);
    const log = join(dir, "out.log");
    await command(
      process.execPath,
      ["-e", "console.log('hello'); console.error('warn')"],
      dir,
      1000,
      log
    );
    const text = readFileSync(log, "utf8");
    assert.ok(text.includes("hello") && text.includes("warn"));
    await command(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(1_200_000) + 'END')"],
      dir,
      1000,
      log
    );
    const big = readFileSync(log, "utf8");
    assert.equal(big.length, 1_000_000);
    assert.ok(big.endsWith("END"));
  }
);

test(
  "command reports a failing exit and a missing program",
  quick,
  async (t) => {
    const dir = directory(t);
    const log = join(dir, "out.log");
    await assert.rejects(
      command(process.execPath, ["-e", "process.exit(3)"], dir, 1000, log),
      (error) =>
        /failed \(3\); see /.test(error.message) && error.message.includes(log)
    );
    await assert.rejects(
      command(
        process.execPath,
        ["-e", "process.kill(process.pid, 'SIGKILL')"],
        dir,
        1000,
        log
      ),
      /failed \(SIGKILL\)/
    );
    await assert.rejects(
      command("definitely-not-a-program-xyz", [], dir, 1000, log),
      /ENOENT/
    );
  }
);

test(
  "command kills the process group at its deadline and on termination signals",
  quick,
  async (t) => {
    const dir = directory(t);
    const log = join(dir, "out.log");
    const sleeper = ["-e", "setTimeout(() => {}, 3000)"];
    await assert.rejects(
      command(process.execPath, sleeper, dir, 200, log),
      /exceeded runtime budget/
    );
    const before = {
      term: process.listenerCount("SIGTERM"),
      int: process.listenerCount("SIGINT"),
    };
    for (const name of ["SIGTERM", "SIGINT"]) {
      const running = command(process.execPath, sleeper, dir, 60_000, log);
      // oxlint-disable-next-line no-await-in-loop -- each signal needs its own running command.
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(
        process.listenerCount(name),
        name === "SIGTERM" ? before.term + 1 : before.int + 1
      );
      const handlers = process.listeners(name);
      handlers.at(-1)();
      // oxlint-disable-next-line no-await-in-loop -- see above.
      await assert.rejects(running, /exceeded runtime budget/);
    }
    assert.equal(process.listenerCount("SIGTERM"), before.term);
    assert.equal(process.listenerCount("SIGINT"), before.int);
  }
);

test(
  "evaluate classifies the repository's own test summary and echoes its output",
  quick,
  async (t) => {
    const dir = directory(t);
    const output = join(dir, "baseline.json");
    const sink = { out: "", err: "" };
    const stream = (name) => ({ write: (chunk) => (sink[name] += chunk) });
    const run = (script) => {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ scripts: { "test:unit": script } })
      );
      return evaluate(output, {
        cwd: dir,
        sink: { stdout: stream("out"), stderr: stream("err") },
      });
    };
    const kind = await run(
      "node -e \"console.log('tests 4 · pass 4 · fail 0 · skipped 0 · todo 0'); console.error('E')\""
    );
    assert.equal(kind, "passed");
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
      kind: "passed",
    });
    assert.equal(readFileSync(output, "utf8").endsWith("\n"), true);
    assert.ok(sink.out.includes("tests 4"));
    assert.ok(sink.err.includes("E"));
    assert.equal(
      await run(
        "node -e \"console.log('tests 4 · pass 3 · fail 1 · skipped 0 · todo 0'); process.exit(1)\""
      ),
      "test-failure"
    );
    assert.equal(
      await run("node -e \"console.log('nothing')\""),
      "infrastructure"
    );
    assert.equal(await run("definitely-not-a-program-xyz"), "infrastructure");
    const unreachable = await evaluate(output, {
      cwd: join(dir, "missing"),
      sink: { stdout: stream("out"), stderr: stream("err") },
    });
    assert.equal(unreachable, "infrastructure");
  }
);

test(
  "main evaluates a baseline, selects staged files and reports no targets",
  quick,
  async (t) => {
    const dir = directory(t);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        scripts: {
          "test:unit":
            "node -e \"console.log('tests 1 · pass 1 · fail 0 · skipped 0 · todo 0')\"",
        },
      })
    );
    const output = join(dir, "baseline.json");
    assert.equal(await main(["evaluate", "--output", output], { cwd: dir }), 0);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { "test:unit": 'node -e "process.exit(1)"' } })
    );
    assert.equal(await main(["evaluate", "--output", output], { cwd: dir }), 1);

    const { root } = repository(t);
    const lines = [];
    const report = join(directory(t), "report");
    assert.equal(
      await main(["staged", "--output", report], {
        cwd: join(root, "scripts"),
        log: (line) => lines.push(line),
      }),
      0
    );
    assert.deepEqual(lines, [
      `Mutation gate: no-targets; report: ${report}`,
      "No production mutation targets were selected",
    ]);
    const summary = JSON.parse(
      readFileSync(join(report, "summary.json"), "utf8")
    );
    assert.equal(summary.mode, "staged");
    assert.equal(summary.budgetMinutes, 30);
    await assert.rejects(main(["bogus"], { cwd: root }), /explicitly/);
  }
);

test(
  "main passes the budget through and fails an invalid one",
  quick,
  async (t) => {
    const { root } = repository(t);
    const report = join(directory(t), "report");
    assert.equal(
      await main(["staged", "--output", report, "--budget-minutes", "7"], {
        cwd: root,
        log: () => {},
      }),
      0
    );
    assert.equal(
      JSON.parse(readFileSync(join(report, "summary.json"), "utf8"))
        .budgetMinutes,
      7
    );
    await assert.rejects(
      main(
        ["staged", "--output", join(report, "other"), "--budget-minutes", "0"],
        { cwd: root, log: () => {} }
      ),
      /--budget-minutes/
    );
  }
);

test(
  "a failed run exits nonzero and prints its diagnostic",
  quick,
  async (t) => {
    const { root } = repository(t);
    writeFileSync(join(root, "scripts/value.mjs"), "export const value = 2;\n");
    execFileSync("git", ["add", "."], { cwd: root, env: gitChildEnv() });
    const lines = [];
    const report = join(directory(t), "report");
    // No package.json in the fixture: the clean baseline cannot run.
    assert.equal(
      await main(["staged", "--output", report], {
        cwd: root,
        log: (line) => lines.push(line),
      }),
      1
    );
    assert.equal(lines[0], `Mutation gate: error; report: ${report}`);
    assert.match(lines[1], /Clean test baseline failed/);
  }
);

test(
  "runMutation records policy, budget and timing for a no-target selection",
  quick,
  async (t) => {
    const { root, git } = repository(t);
    writeFileSync(join(root, "README.md"), "docs\n");
    git("add", ".");
    const output = join(directory(t), "report");
    const result = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output,
      budgetMinutes: 12,
    });
    assert.equal(result.status, "no-targets");
    assert.equal(result.budgetMinutes, 12);
    assert.match(result.policy, /^80% killed/);
    assert.match(result.coverage, /^Native Node coverage per test file/);
    const text = readFileSync(join(output, "summary.json"), "utf8");
    assert.ok(text.endsWith("}\n"));
    const saved = JSON.parse(text);
    assert.ok(saved.elapsedMs >= 0 && saved.elapsedMs < 60_000);
    assert.equal(saved.status, "no-targets");
    await assert.rejects(
      runMutation({
        root,
        selection: selectSnapshot(root, { mode: "staged" }),
        output: join(root, "inside"),
        budgetMinutes: 5,
      }),
      /outside the source repository/
    );
  }
);

test("report directories resolve through the nearest existing ancestor", (t) => {
  const dir = directory(t);
  assert.equal(existingAncestor(dir), dir);
  assert.equal(existingAncestor(join(dir, "a", "b")), dir);
  assert.equal(existingAncestor("/definitely-missing-root-xyz/a"), "/");
});

test("remaining budget counts down and throws once spent", () => {
  assert.equal(remainingMilliseconds(60_000, 1_000, 11_000), 50_000);
  assert.throws(
    () => remainingMilliseconds(60_000, 0, 60_000),
    /1-minute runtime budget/
  );
  assert.throws(
    () => remainingMilliseconds(120_000, 0, 130_000),
    /2-minute runtime budget/
  );
  assert.ok(remainingMilliseconds(60_000, Date.now()) > 50_000);
});

test("worker count is half the cores, between one and four", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 8, 9, 12, 64].map(workerCount),
    [1, 1, 1, 2, 4, 4, 4, 4]
  );
});

test("the entry-point test matches only the module's own path", () => {
  assert.equal(isEntryPoint("/a/b.mjs", "/a/b.mjs"), true);
  assert.equal(isEntryPoint("/a/c.mjs", "/a/b.mjs"), false);
  assert.equal(isEntryPoint(undefined, "/a/b.mjs"), false);
  assert.equal(isEntryPoint("", ""), false);
});

test("a changed index aborts selection", () => {
  const entry = { mode: "100644", oid: "a", path: "x" };
  assertIndexUnchanged([entry], [{ ...entry }]);
  assert.throws(
    () => assertIndexUnchanged([entry], [{ ...entry, oid: "b" }]),
    /Index changed/
  );
  assert.throws(
    () => assertIndexUnchanged([entry], []),
    /retry mutation testing/
  );
});

test("shallow history only blocks diff mode, and diff reads the commit, not the index", (t) => {
  const { root, git } = repository(t);
  writeFileSync(join(root, "scripts/value.mjs"), "export const value = 2;\n");
  git("commit", "-qam", "second");
  const shallow = directory(t);
  execFileSync(
    "git",
    ["clone", "-q", "--depth", "1", `file://${root}`, shallow],
    { env: gitChildEnv() }
  );
  const staged = selectSnapshot(shallow, { mode: "staged" });
  assert.equal(staged.comparison, "index");
  assert.equal(staged.comparisonBase, staged.assessedCommit);
  assert.throws(
    () => selectSnapshot(shallow, { mode: "diff", base: "HEAD", head: "HEAD" }),
    /unshallow/
  );

  const base = git("rev-parse", "HEAD^").trim();
  const head = git("rev-parse", "HEAD").trim();
  writeFileSync(join(root, "scripts/value.mjs"), "export const value = 3;\n");
  git("add", ".");
  const diff = selectSnapshot(root, { mode: "diff", base, head });
  assert.equal(diff.comparison, "merge-base");
  assert.equal(diff.comparisonBase, base);
  const committed = git("ls-tree", "-r", head).split("\n").filter(Boolean);
  assert.equal(diff.entries.length, committed.length);
  assert.ok(committed[0].includes(diff.entries[0].oid));
  assert.equal(
    selectSnapshot(root, { mode: "diff", base, head, comparison: "direct" })
      .comparison,
    "direct"
  );
  assert.throws(
    () => selectSnapshot(root, { mode: "diff", head }),
    /--base and --head/
  );
  assert.throws(
    () => selectSnapshot(root, { mode: "diff", base }),
    /--base and --head/
  );
});

test("the direct comparison uses the base itself, the default uses the merge base", (t) => {
  const { root, git } = repository(t);
  const root0 = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", "-b", "side");
  writeFileSync(join(root, "scripts/side.mjs"), "export const side = 1;\n");
  git("add", ".");
  git("commit", "-qm", "side");
  const side = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", "-");
  writeFileSync(join(root, "scripts/main.mjs"), "export const main = 1;\n");
  git("add", ".");
  git("commit", "-qm", "main");
  const mainCommit = git("rev-parse", "HEAD").trim();
  const merged = selectSnapshot(root, {
    mode: "diff",
    base: mainCommit,
    head: side,
  });
  assert.equal(merged.comparisonBase, root0);
  assert.deepEqual(merged.files, ["scripts/side.mjs"]);
  const direct = selectSnapshot(root, {
    mode: "diff",
    base: mainCommit,
    head: side,
    comparison: "direct",
  });
  assert.equal(direct.comparisonBase, mainCommit);
  assert.deepEqual(direct.files, ["scripts/side.mjs"]);
});

test("selected files are sorted and exclude non-production paths", (t) => {
  const { root, git } = repository(t);
  mkdirSync(join(root, "coordinator"));
  for (const path of [
    "scripts/z.mjs",
    "coordinator/b.mjs",
    "scripts/a.mjs",
    "scripts/a.test.mjs",
    "scripts/n.txt",
  ])
    writeFileSync(join(root, path), "export {};\n");
  git("add", ".");
  assert.deepEqual(selectSnapshot(root, { mode: "staged" }).files, [
    "coordinator/b.mjs",
    "scripts/a.mjs",
    "scripts/z.mjs",
  ]);
});

test("export keeps executable modes, nested paths and refuses unsafe entries", async (t) => {
  const { root, git } = repository(t);
  const oid = git("rev-parse", "HEAD:scripts/value.mjs").trim();
  const destination = join(directory(t), "nested/export");
  await exportSnapshot(
    root,
    {
      entries: [
        { mode: "100755", oid, path: "scripts/run.mjs" },
        { mode: "100644", oid, path: "docs/deep/file.mjs" },
      ],
    },
    destination
  );
  const executable = (path) =>
    (statSync(join(destination, path)).mode & 0o100) !== 0;
  assert.equal(executable("scripts/run.mjs"), true);
  assert.equal(executable("docs/deep/file.mjs"), false);
  assert.equal(
    readFileSync(join(destination, "docs/deep/file.mjs"), "utf8"),
    "export const value = 1;\n"
  );
  const bad = join(directory(t), "bad");
  for (const entry of [
    { mode: "100644", oid, path: "../escape.mjs" },
    { mode: "100644", oid, path: "a\\b.mjs" },
    { mode: "120000", oid, path: "link.mjs" },
    { mode: "160000", oid, path: "module" },
    { mode: "", oid, path: "empty.mjs" },
  ])
    // oxlint-disable-next-line no-await-in-loop -- each unsafe entry is checked independently.
    await assert.rejects(
      exportSnapshot(root, { entries: [entry] }, bad),
      /Unsupported snapshot entry/,
      JSON.stringify(entry)
    );
});

test(
  "lockfiles in the snapshot are installed before the baseline",
  { timeout: 60_000 },
  async (t) => {
    const { root, git } = repository(t);
    const lock = JSON.stringify({
      name: "x",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "x" } },
    });
    mkdirSync(join(root, "coordinator"));
    for (const base of [".", "coordinator"]) {
      writeFileSync(join(root, base, "package-lock.json"), lock);
      writeFileSync(
        join(root, base, "package.json"),
        JSON.stringify({
          name: "x",
          scripts: { "test:unit": 'node -e "process.exit(1)"' },
        })
      );
    }
    writeFileSync(join(root, "scripts/value.mjs"), "export const value = 2;\n");
    git("add", ".");
    const output = join(directory(t), "report");
    const result = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output,
    });
    assert.match(result.message, /Clean test baseline failed/);
    assert.equal(existsSync(join(output, "install.log")), true);
    assert.equal(existsSync(join(output, "coordinator-install.log")), true);
  }
);

function pathsRepository(t) {
  const fixture = repository(t);
  const { root, git } = fixture;
  mkdirSync(join(root, "coordinator/fixtures"), { recursive: true });
  for (const path of [
    "coordinator/b.mjs",
    "scripts/a.test.mjs",
    "scripts/n.txt",
    "coordinator/fixtures/f.mjs",
    "scripts/[x].mjs",
  ])
    writeFileSync(join(root, path), "export {};\n");
  git("add", ".");
  git("commit", "-qm", "more");
  return fixture;
}

test("paths mode selects the named files from HEAD, sorted and de-duplicated", (t) => {
  const { root, git } = pathsRepository(t);
  const selected = selectSnapshot(root, {
    mode: "paths",
    paths: [
      "scripts/value.mjs",
      "coordinator/b.mjs",
      "./scripts/value.mjs",
      "coordinator/../coordinator/b.mjs",
    ],
  });
  assert.deepEqual(selected.files, ["coordinator/b.mjs", "scripts/value.mjs"]);
  assert.deepEqual(selected.paths, selected.files);
  assert.equal(selected.mode, "paths");
  assert.equal(selected.comparison, "none");
  assert.equal(selected.comparisonBase, null);
  assert.equal(selected.assessedCommit, git("rev-parse", "HEAD").trim());
  const committed = git("ls-tree", "-r", "HEAD").split("\n").filter(Boolean);
  assert.equal(selected.entries.length, committed.length);
});

test("paths mode reads HEAD, not the index or the working tree", (t) => {
  const { root, git } = pathsRepository(t);
  writeFileSync(join(root, "scripts/new.mjs"), "export {};\n");
  git("add", ".");
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths: ["scripts/new.mjs"] }),
    /missing at HEAD/
  );
  git("rm", "-q", "--cached", "scripts/value.mjs");
  assert.deepEqual(
    selectSnapshot(root, { mode: "paths", paths: ["scripts/value.mjs"] }).files,
    ["scripts/value.mjs"]
  );
});

test("paths mode resolves paths against the working directory", (t) => {
  const { root } = pathsRepository(t);
  const options = { mode: "paths", cwd: join(root, "scripts") };
  assert.deepEqual(
    selectSnapshot(root, {
      ...options,
      paths: ["value.mjs", "../coordinator/b.mjs"],
    }).files,
    ["coordinator/b.mjs", "scripts/value.mjs"]
  );
  assert.deepEqual(
    selectSnapshot(root, {
      ...options,
      paths: [join(root, "scripts/value.mjs")],
    }).files,
    ["scripts/value.mjs"]
  );
});

test("paths mode rejects every unusable path, naming each and dropping none", (t) => {
  const { root } = pathsRepository(t);
  const reject = (paths, pattern) =>
    assert.throws(
      () => selectSnapshot(root, { mode: "paths", paths }),
      pattern,
      paths.join(" ")
    );
  reject([], /at least one path/);
  reject(["scripts/*.mjs"], /glob.*scripts\/\*\.mjs/s);
  reject(["scripts/[x].mjs"], /glob/);
  reject(["scripts/{a,b}.mjs"], /glob/);
  reject(["scripts/v?lue.mjs"], /glob/);
  reject(["../outside.mjs"], /outside the repository.*\.\.\/outside\.mjs/s);
  reject(["/etc/hosts"], /outside the repository/);
  reject(["scripts/gone.mjs"], /missing at HEAD.*scripts\/gone\.mjs/s);
  reject(["scripts"], /ineligible/);
  reject(["scripts/sub.mjs"], /missing at HEAD/);
  reject(["scripts/nodir/value.mjs"], /missing at HEAD.*nodir/s);
  reject(["scripts/a.test.mjs"], /ineligible.*scripts\/a\.test\.mjs/s);
  reject(["scripts/n.txt"], /ineligible/);
  reject(["coordinator/fixtures/f.mjs"], /ineligible/);
  reject(["scripts/mutation-node-runner.mjs"], /ineligible/);
  reject(["scripts/value.mjs", "scripts/n.txt"], /scripts\/n\.txt/);
  assert.throws(
    () =>
      selectSnapshot(root, {
        mode: "paths",
        paths: ["scripts/n.txt", "scripts/gone.mjs", "../x.mjs"],
      }),
    (error) =>
      /scripts\/n\.txt/.test(error.message) &&
      /scripts\/gone\.mjs/.test(error.message) &&
      /\.\.\/x\.mjs/.test(error.message)
  );
});

test("paths mode refuses diff-only options and non-regular tracked entries", (t) => {
  const { root, git } = pathsRepository(t);
  const paths = ["scripts/value.mjs"];
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths, base: "HEAD" }),
    /--base/
  );
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths, comparison: "direct" }),
    /--comparison/
  );
  symlinkSync("value.mjs", join(root, "scripts/link.mjs"));
  git("add", ".");
  git("commit", "-qm", "link");
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths: ["scripts/link.mjs"] }),
    /not a regular file/
  );
  assert.deepEqual(
    selectSnapshot(root, { mode: "paths", paths, head: "HEAD~1" }).files,
    paths
  );
});

test(
  "main records the paths mode and explicit paths in both summaries",
  quick,
  async (t) => {
    const { root } = pathsRepository(t);
    const report = join(directory(t), "report");
    // No package.json in the fixture: the baseline fails after selection.
    assert.equal(
      await main(
        [
          "paths",
          "--output",
          report,
          "--budget-minutes",
          "5",
          "scripts/value.mjs",
        ],
        { cwd: root, log: () => {} }
      ),
      1
    );
    const summary = JSON.parse(
      readFileSync(join(report, "summary.json"), "utf8")
    );
    assert.equal(summary.mode, "paths");
    assert.deepEqual(summary.paths, ["scripts/value.mjs"]);
    assert.equal(summary.budgetMinutes, 5);
    const text = readFileSync(join(report, "summary.md"), "utf8");
    assert.ok(text.includes("Mode: paths"));
    assert.ok(text.includes('Explicit paths: ["scripts/value.mjs"]'));
    await assert.rejects(
      main(["paths", "--output", join(report, "x"), "scripts/*.mjs"], {
        cwd: root,
        log: () => {},
      }),
      /glob/
    );
  }
);
