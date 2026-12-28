// The comparison base a run repository without a remote names: RATCHET_BASE_REF,
// then FACTORY_DIFF_BASE, then the `origin/main` default.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  allowance,
  entries,
  fixture,
  lines,
  rule,
  singleThreadedOxlint,
} from "./test-support/ratchet-rule-fixture.ts";

// A repository with no remote and no `origin/main`, where work committed after
// the base raised the allowance entry of `big.ts`.
function grownSinceBase(t: Parameters<typeof fixture>[0]) {
  const repo = fixture(t);
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  repo.write("big.ts", lines(302));
  repo.write(allowance, entries({ "big.ts": { [rule]: 2 } }));
  repo.git("commit", "-qam", "grow the allowance entry");
  const check = (env: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, ["scripts/ratchet-cli.ts", ...args], {
      cwd: repo.cwd,
      encoding: "utf8",
      env: { ...singleThreadedOxlint, ...env },
    });
  return { ...repo, check };
}

test("FACTORY_DIFF_BASE makes the default check fail on an entry that grew since the base", (t) => {
  const { base, check } = grownSinceBase(t);
  assert.equal(check({}).status, 0, "without the variable the base is HEAD");
  const result = check({ FACTORY_DIFF_BASE: base.trim() });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /allowance grew|grew from/);
});

test("RATCHET_BASE_REF wins over FACTORY_DIFF_BASE", (t) => {
  const { git, check } = grownSinceBase(t);
  const head = git("rev-parse", "HEAD").trim();
  const result = check({
    RATCHET_BASE_REF: head,
    FACTORY_DIFF_BASE: "no-such-commit",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("a named base that does not resolve fails, naming the variable and value, with no remote", (t) => {
  const { check } = grownSinceBase(t);
  for (const variable of ["RATCHET_BASE_REF", "FACTORY_DIFF_BASE"]) {
    const result = check({ [variable]: "no-such-commit" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`${variable}=no-such-commit`));
  }
});

test("a named base does not change --staged", (t) => {
  const { git, check } = grownSinceBase(t);
  git("commit", "-q", "--allow-empty", "-m", "nothing");
  const result = check({ FACTORY_DIFF_BASE: "no-such-commit" }, "--staged");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(check({}).status, 0);
});

test("a named base with no merge-base with HEAD fails naming the variable and value", (t) => {
  const { git, check } = grownSinceBase(t);
  const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const unrelated = git("commit-tree", emptyTree, "-m", "unrelated").trim();
  const result = check({ FACTORY_DIFF_BASE: unrelated });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, new RegExp(`FACTORY_DIFF_BASE=${unrelated}`));
});

test("a named base does not change --committed", (t) => {
  const { base, check } = grownSinceBase(t);
  const result = check(
    { FACTORY_DIFF_BASE: "no-such-commit" },
    "--committed",
    base.trim(),
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /allowance grew|grew from/);
  assert.doesNotMatch(result.stderr, /FACTORY_DIFF_BASE/);
});

test("--transfer reads the named base, and refuses one that does not resolve", (t) => {
  const { git, write, check } = grownSinceBase(t);
  write("old.mjs", "export const a = 1;\n");
  write(allowance, entries({ "old.mjs": { "typescript-only": 1 } }));
  git("add", ".");
  git("commit", "-qm", "grandfather old.mjs");
  git("mv", "old.mjs", "new.ts");
  const refused = check(
    { RATCHET_BASE_REF: "no-such-commit" },
    "--transfer",
    "old.mjs",
    "new.ts",
  );
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /RATCHET_BASE_REF=no-such-commit/);
  const moved = check(
    { FACTORY_DIFF_BASE: git("rev-parse", "HEAD").trim() },
    "--transfer",
    "old.mjs",
    "new.ts",
  );
  assert.equal(moved.status, 0, moved.stderr);
});
