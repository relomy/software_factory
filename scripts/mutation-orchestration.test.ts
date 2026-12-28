import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../coordinator/git-env.ts";
import { hangBounds } from "./hang-bounds.ts";
import {
  isEntryPoint,
  main as rawMain,
  runMutation as rawRunMutation,
  selectSnapshot,
} from "./mutation.ts";
import {
  directory,
  pathsRepository,
  repository,
} from "./test-support/mutation-repository.ts";
import { isRecord, readJson } from "./test-support/json-reader.ts";

function readRecord(text: string) {
  const value = readJson(text);
  assert.ok(isRecord(value));
  return value;
}

// A mutant that hangs the code under test must fail an assertion here; see
// hang-bounds.ts for the tight mutation-run bounds and the ordinary-run ones.
const { bounded, quick } = hangBounds();
const main = bounded(rawMain);
const runMutation = bounded(rawRunMutation, 6000);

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
      }),
    );
    const output = join(dir, "baseline.json");
    assert.equal(await main(["evaluate", "--output", output], { cwd: dir }), 0);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { "test:unit": 'node -e "process.exit(1)"' } }),
    );
    assert.equal(await main(["evaluate", "--output", output], { cwd: dir }), 1);

    const { root } = repository(t);
    const lines: string[] = [];
    const report = join(directory(t), "report");
    assert.equal(
      await main(["staged", "--output", report], {
        cwd: join(root, "scripts"),
        log: (line: string) => lines.push(line),
      }),
      0,
    );
    assert.deepEqual(lines, [
      `Mutation gate: no-targets; report: ${report}`,
      "No production mutation targets were selected",
    ]);
    const summary = readRecord(
      readFileSync(join(report, "summary.json"), "utf8"),
    );
    assert.equal(summary.mode, "staged");
    assert.equal(summary.budgetMinutes, 30);
    await assert.rejects(main(["bogus"], { cwd: root }), /explicitly/);
  },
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
      0,
    );
    assert.equal(
      readRecord(readFileSync(join(report, "summary.json"), "utf8"))
        .budgetMinutes,
      7,
    );
    await assert.rejects(
      main(
        ["staged", "--output", join(report, "other"), "--budget-minutes", "0"],
        { cwd: root, log: () => {} },
      ),
      /--budget-minutes/,
    );
  },
);

test(
  "a failed run exits nonzero and prints its diagnostic",
  quick,
  async (t) => {
    const { root } = repository(t);
    writeFileSync(join(root, "scripts/value.mjs"), "export const value = 2;\n");
    execFileSync("git", ["add", "."], { cwd: root, env: gitChildEnv() });
    const lines: string[] = [];
    const report = join(directory(t), "report");
    // No package.json in the fixture: the clean baseline cannot run.
    assert.equal(
      await main(["staged", "--output", report], {
        cwd: root,
        log: (line: string) => lines.push(line),
      }),
      1,
    );
    assert.equal(lines[0], `Mutation gate: error; report: ${report}`);
    const diagnostic = lines[1];
    assert.ok(typeof diagnostic === "string");
    assert.match(diagnostic, /Clean test baseline failed/);
  },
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
    assert.ok(typeof result.policy === "string");
    assert.match(result.policy, /^80% killed/);
    assert.ok(typeof result.coverage === "string");
    assert.match(result.coverage, /^Native Node coverage per test file/);
    const text = readFileSync(join(output, "summary.json"), "utf8");
    assert.ok(text.endsWith("}\n"));
    const saved = readRecord(text);
    assert.ok(
      typeof saved.elapsedMs === "number" &&
        saved.elapsedMs >= 0 &&
        saved.elapsedMs < 60_000,
    );
    assert.equal(saved.status, "no-targets");
    await assert.rejects(
      runMutation({
        root,
        selection: selectSnapshot(root, { mode: "staged" }),
        output: join(root, "inside"),
        budgetMinutes: 5,
      }),
      /outside the source repository/,
    );
  },
);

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
    mkdirSync(join(root, "coordinator"));
    const pnpmLock = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";
    const lockfiles: [string, string, string][] = [
      [".", "pnpm-lock.yaml", pnpmLock],
      ["coordinator", "pnpm-lock.yaml", pnpmLock],
    ];
    for (const [base, lockfile, content] of lockfiles) {
      writeFileSync(join(root, base, lockfile), content);
      writeFileSync(
        join(root, base, "package.json"),
        JSON.stringify({
          name: "x",
          scripts: { "test:unit": 'node -e "process.exit(1)"' },
        }),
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
    assert.ok(typeof result.message === "string");
    assert.match(result.message, /Clean test baseline failed/);
    assert.equal(existsSync(join(output, "install.log")), true);
    assert.equal(existsSync(join(output, "coordinator-install.log")), true);
  },
);

test(
  "a snapshot project without its lockfile fails naming the lockfile",
  quick,
  async (t) => {
    const { root, git } = repository(t);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "x", devDependencies: { left: "1.0.0" } }),
    );
    writeFileSync(join(root, "scripts/value.mjs"), "export const value = 2;\n");
    git("add", ".");
    const result = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(directory(t), "report"),
    });
    assert.equal(result.status, "error");
    assert.ok(typeof result.message === "string");
    assert.match(result.message, /pnpm-lock\.yaml/);
    assert.doesNotMatch(result.message, /Clean test baseline/);
  },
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
        { cwd: root, log: () => {} },
      ),
      1,
    );
    const summary = readRecord(
      readFileSync(join(report, "summary.json"), "utf8"),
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
      /glob/,
    );
  },
);
