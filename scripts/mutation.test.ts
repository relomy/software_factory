import { test, type TestContext } from "node:test";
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
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../coordinator/git-env.ts";
import { selectSnapshot, exportSnapshot, runMutation } from "./mutation.ts";
import { isRecord, readJson } from "./test-support/json-reader.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

function readRecord(text: string) {
  const value = readJson(text);
  assert.ok(isRecord(value));
  return value;
}

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mutation-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitUntrimmed = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: gitChildEnv(),
      encoding: "utf8",
    });
  createScratchRepo(root);
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/value.mjs"), "export const value = 1;\n");
  gitUntrimmed("add", ".");
  gitUntrimmed("commit", "-qm", "fixture");
  return { root, git: gitUntrimmed };
}

// A file whose name holds every glob metacharacter Stryker's `mutate` list could misread, and a newline.
const oddFilename = "scripts/odd [x]*?\nfile.mjs";
// Committed and unchanged, so never a mutation target. Each is matched by the odd name read as a glob with part
// of it unescaped: `[x]` as a character class (`xab`) or `*?` as wildcards (`[x]ab`).
const decoys = ["scripts/odd [x]ab\nfile.mjs", "scripts/odd xab\nfile.mjs"];

test("snapshot rejects symlinks and reports cannot write into the source through aliases", async (t) => {
  const { root, git } = repository(t);
  symlinkSync("value.mjs", join(root, "scripts/link.mjs"));
  git("add", ".");
  const selection = selectSnapshot(root, { mode: "staged" });
  await assert.rejects(
    exportSnapshot(root, selection, join(root, "export")),
    /Unsupported snapshot entry/,
  );
  await assert.rejects(
    runMutation({ root, selection, output: join(root, "report") }),
    /outside/,
  );
  const alias = mkdtempSync(join(tmpdir(), "mutation-alias-"));
  t.after(() => rmSync(alias, { recursive: true, force: true }));
  symlinkSync(root, join(alias, "source"));
  await assert.rejects(
    runMutation({ root, selection, output: join(alias, "source/report") }),
    /outside/,
  );
  writeFileSync(join(alias, "existing"), "retain me");
  await assert.rejects(
    runMutation({ root, selection, output: alias }),
    /empty/,
  );
  assert.equal(readFileSync(join(alias, "existing"), "utf8"), "retain me");
});

test(
  "real ESM mutants survive weak tests, die with assertions, and stop on a failing baseline",
  { timeout: 120_000 },
  async (t) => {
    const { root, git } = repository(t);
    for (const decoy of decoys)
      writeFileSync(join(root, decoy), "export const decoy = (n) => n > 0;\n");
    git("add", ".");
    git("commit", "-qm", "decoys");
    const output = mkdtempSync(join(tmpdir(), "mutation-evidence-"));
    t.after(() => rmSync(output, { recursive: true, force: true }));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        scripts: {
          "test:unit": "node --test --test-reporter=tap scripts/*.test.mjs",
        },
      }),
    );
    writeFileSync(
      join(root, "scripts/value.mjs"),
      "export const positive = (n) => n > 0;\n",
    );
    const testPath = join(root, "scripts/value.test.mjs");
    writeFileSync(
      testPath,
      'import { positive } from "./value.mjs";\nimport { test } from "node:test";\ntest("weak", () => { positive(1); });\n',
    );
    writeFileSync(
      join(root, oddFilename),
      "export const positive = (n) => n > 0;\n",
    );
    writeFileSync(
      join(root, "scripts/odd.test.mjs"),
      `import { positive } from ${JSON.stringify(`./${encodeURIComponent(oddFilename.slice("scripts/".length))}`)};\nimport { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("strong", () => { assert.equal(positive(0), false); assert.equal(positive(-1), false); assert.equal(positive(1), true); });\n`,
    );
    git("add", ".");
    const before = git("diff", "--cached");
    const refs = git("show-ref");
    writeFileSync(testPath, "unstaged test must not execute\n");
    writeFileSync(
      join(root, "scripts/untracked.test.mjs"),
      "untracked test must not execute\n",
    );
    const weak = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "weak"),
    });
    assert.equal(weak.status, "failed", JSON.stringify(weak));
    assert.ok(typeof weak.survived === "number" && weak.survived > 0);
    assert.ok(typeof weak.baselineMs === "number");
    assert.ok(typeof weak.elapsedMs === "number");
    assert.ok(weak.baselineMs >= 0 && weak.baselineMs <= weak.elapsedMs);
    assert.ok(weak.elapsedMs < 120_000);
    assert.ok(typeof weak.concurrency === "number");
    assert.equal(weak.concurrency >= 1 && weak.concurrency <= 4, true);
    // Stryker read the odd name literally: it mutated that file and neither decoy.
    const mutated = readRecord(
      readFileSync(join(output, "weak/mutations.json"), "utf8"),
    ).files;
    assert.ok(isRecord(mutated));
    assert.deepEqual(Object.keys(mutated).toSorted(), [
      oddFilename,
      "scripts/value.mjs",
    ]);
    assert.equal(git("diff", "--cached"), before);
    assert.equal(git("show-ref"), refs);
    rmSync(join(root, "scripts/untracked.test.mjs"));
    writeFileSync(
      testPath,
      'import { positive } from "./value.mjs";\nimport { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("strong", () => { assert.equal(positive(0), false); assert.equal(positive(-1), false); assert.equal(positive(1), true); });\n',
    );
    git("add", ".");
    const strong = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "strong"),
    });
    assert.equal(strong.status, "passed", JSON.stringify(strong));
    assert.ok(typeof strong.killed === "number" && strong.killed > 0);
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
    assert.deepEqual(diff.files, [oddFilename, "scripts/value.mjs"]);
    assert.deepEqual(
      readJson(readFileSync(join(output, "diff/summary.json"), "utf8")),
      diff,
    );
    assert.equal(git("diff", "--cached"), "");
    writeFileSync(testPath, git("show", "HEAD:scripts/value.test.mjs"));
    writeFileSync(
      join(root, "scripts/value.mjs"),
      "export const positive = (n) => n > 0;\nexport const unused = (n) => n === 7;\n",
    );
    git("add", ".");
    const uncovered = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "uncovered"),
    });
    assert.equal(uncovered.status, "failed", JSON.stringify(uncovered));
    assert.ok(
      typeof uncovered.uncovered === "number" && uncovered.uncovered > 0,
    );
    writeFileSync(
      testPath,
      'import { test } from "node:test";\ntest("broken", () => { throw new Error("original failure"); });\n',
    );
    git("add", ".");
    const failed = await runMutation({
      root,
      selection: selectSnapshot(root, { mode: "staged" }),
      output: join(output, "baseline-failure"),
    });
    assert.equal(failed.status, "error");
    assert.ok(typeof failed.message === "string");
    assert.match(failed.message, /Clean test baseline failed/);
    assert.equal(
      existsSync(join(output, "baseline-failure", "mutation.log")),
      false,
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
        }),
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
      assert.ok(typeof result.message === "string");
      assert.match(result.message, /Clean test baseline failed/);
    }
  },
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
    /No production mutation targets/,
  );
});
