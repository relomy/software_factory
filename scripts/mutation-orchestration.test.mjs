import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../coordinator/git-env.mjs";
import { hangBounds } from "./hang-bounds.ts";
import {
  command as rawCommand,
  evaluate as rawEvaluate,
  isEntryPoint,
  main as rawMain,
  remainingMilliseconds,
  runMutation as rawRunMutation,
  selectSnapshot,
  workerCount,
} from "./mutation.mjs";
import {
  directory,
  pathsRepository,
  repository,
} from "./test-support/mutation-repository.ts";

// A mutant that hangs the code under test must fail an assertion here; see
// hang-bounds.ts for the tight mutation-run bounds and the ordinary-run ones.
const { bounded, quick, commandDeadline } = hangBounds();
const command = bounded(rawCommand);
const evaluate = bounded(rawEvaluate);
const main = bounded(rawMain);
const runMutation = bounded(rawRunMutation, 6000);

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
      commandDeadline,
      log
    );
    const text = readFileSync(log, "utf8");
    assert.ok(text.includes("hello") && text.includes("warn"));
    await command(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(1_200_000) + 'END')"],
      dir,
      commandDeadline,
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
      command(
        process.execPath,
        ["-e", "process.exit(3)"],
        dir,
        commandDeadline,
        log
      ),
      (error) =>
        /failed \(3\); see /.test(error.message) && error.message.includes(log)
    );
    await assert.rejects(
      command(
        process.execPath,
        ["-e", "process.kill(process.pid, 'SIGKILL')"],
        dir,
        commandDeadline,
        log
      ),
      /failed \(SIGKILL\)/
    );
    await assert.rejects(
      command("definitely-not-a-program-xyz", [], dir, commandDeadline, log),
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
