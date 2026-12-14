import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../coordinator/git-env.ts";
import {
  assertIndexUnchanged,
  exportSnapshot,
  selectSnapshot,
} from "./mutation.ts";
import { directory, repository } from "./test-support/mutation-repository.ts";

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
    "export const value = 2;\n",
  );
  assert.equal(
    readFileSync(join(destination, "scripts/value.test.mjs"), "utf8"),
    "staged test\n",
  );
  assert.equal(existsSync(join(destination, "scripts/untracked.mjs")), false);
  rmSync(destination, { recursive: true });
  assert.deepEqual(readFileSync(indexPath), indexBefore);
  assert.equal(git("status", "--porcelain=v1"), before);
  assert.equal(git("show-ref"), refs);
  assert.equal(
    git("diff", "--cached", "--name-only").trim().split("\n").length,
    2,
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
    [],
  );
  assert.deepEqual(selectSnapshot(root, { mode: "staged" }).files, []);
  assert.throws(() => selectSnapshot(root, { mode: "diff", head }), /base/);
  git("checkout", "-qb", "diverged", base);
  writeFileSync(join(root, "scripts/base-only.mjs"), "base only\n");
  git("add", ".");
  writeFileSync(
    join(root, "scripts/renamed [x]\nfile.mjs"),
    "export const value = 1;\n",
  );
  git("add", ".");
  git("commit", "-qm", "diverge");
  assert.equal(
    selectSnapshot(root, { mode: "diff", base: "HEAD", head }).comparisonBase,
    base,
  );
  assert.deepEqual(
    selectSnapshot(root, {
      mode: "diff",
      base: "HEAD",
      head,
      comparison: "direct",
    }).files,
    [],
  );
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
    /comparison/,
  );
});

test("a changed index aborts selection", () => {
  const entry = { mode: "100644", oid: "a", path: "x" };
  assertIndexUnchanged([entry], [{ ...entry }]);
  assert.throws(
    () => assertIndexUnchanged([entry], [{ ...entry, oid: "b" }]),
    /Index changed/,
  );
  assert.throws(
    () => assertIndexUnchanged([entry], []),
    /retry mutation testing/,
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
    { env: gitChildEnv() },
  );
  const staged = selectSnapshot(shallow, { mode: "staged" });
  assert.equal(staged.comparison, "index");
  assert.equal(staged.comparisonBase, staged.assessedCommit);
  assert.throws(
    () => selectSnapshot(shallow, { mode: "diff", base: "HEAD", head: "HEAD" }),
    /unshallow/,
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
  assert.ok(committed[0]!.includes(diff.entries[0]!.oid));
  assert.equal(
    selectSnapshot(root, { mode: "diff", base, head, comparison: "direct" })
      .comparison,
    "direct",
  );
  assert.throws(
    () => selectSnapshot(root, { mode: "diff", head }),
    /--base and --head/,
  );
  assert.throws(
    () => selectSnapshot(root, { mode: "diff", base }),
    /--base and --head/,
  );
});

test("shallow diff selection refuses incomplete history with fetch guidance", (t) => {
  const { root, git } = repository(t);
  const shallow = join(root, "shallow");
  git("clone", "-q", "--depth=1", pathToFileURL(root).href, shallow);
  assert.throws(
    () => selectSnapshot(shallow, { mode: "diff", base: "HEAD", head: "HEAD" }),
    /full history.*unshallow/,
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
