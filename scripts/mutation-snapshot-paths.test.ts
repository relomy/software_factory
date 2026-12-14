import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { existingAncestor, selectSnapshot } from "./mutation.ts";
import {
  directory,
  pathsRepository,
} from "./test-support/mutation-repository.ts";

test("report directories resolve through the nearest existing ancestor", (t) => {
  const dir = directory(t);
  assert.equal(existingAncestor(dir), dir);
  assert.equal(existingAncestor(join(dir, "a", "b")), dir);
  assert.equal(existingAncestor("/definitely-missing-root-xyz/a"), "/");
});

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
    /missing at HEAD/,
  );
  git("rm", "-q", "--cached", "scripts/value.mjs");
  assert.deepEqual(
    selectSnapshot(root, { mode: "paths", paths: ["scripts/value.mjs"] }).files,
    ["scripts/value.mjs"],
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
    ["coordinator/b.mjs", "scripts/value.mjs"],
  );
  assert.deepEqual(
    selectSnapshot(root, {
      ...options,
      paths: [join(root, "scripts/value.mjs")],
    }).files,
    ["scripts/value.mjs"],
  );
});

test("paths mode rejects every unusable path, naming each and dropping none", (t) => {
  const { root } = pathsRepository(t);
  const reject = (paths: string[], pattern: RegExp) =>
    assert.throws(
      () => selectSnapshot(root, { mode: "paths", paths }),
      pattern,
      paths.join(" "),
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
  reject(["scripts/mutation-node-runner.ts"], /ineligible/);
  reject(["scripts/value.mjs", "scripts/n.txt"], /scripts\/n\.txt/);
  assert.throws(
    () =>
      selectSnapshot(root, {
        mode: "paths",
        paths: ["scripts/n.txt", "scripts/gone.mjs", "../x.mjs"],
      }),
    (error: Error) =>
      /scripts\/n\.txt/.test(error.message) &&
      /scripts\/gone\.mjs/.test(error.message) &&
      /\.\.\/x\.mjs/.test(error.message),
  );
});

test("paths mode refuses diff-only options and non-regular tracked entries", (t) => {
  const { root, git } = pathsRepository(t);
  const paths = ["scripts/value.mjs"];
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths, base: "HEAD" }),
    /--base/,
  );
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths, comparison: "direct" }),
    /--comparison/,
  );
  symlinkSync("value.mjs", join(root, "scripts/link.mjs"));
  git("add", ".");
  git("commit", "-qm", "link");
  assert.throws(
    () => selectSnapshot(root, { mode: "paths", paths: ["scripts/link.mjs"] }),
    /not a regular file/,
  );
  assert.deepEqual(
    selectSnapshot(root, { mode: "paths", paths, head: "HEAD~1" }).files,
    paths,
  );
});
