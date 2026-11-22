// `--transfer` after a `.mjs` to `.ts` rename, through the ratchet-cli front end
// in a real repository: the stale typescript-only entry goes, every other rule's
// entry comes along, and a rename Git does not detect is not rescued.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  allowance,
  entries,
  fixture,
  lines,
  ok,
  rule as maxLines,
} from "./test-support/ratchet-count-fixture.ts";

const only = "typescript-only";
const sloppy = "eslint(eqeqeq)";
const twoViolations = (n: number) =>
  `${lines(n - 1)}export const a = (x) => x == 1 || x == 2;\n`;

// Base commit: `old.mjs` carries the given entries; origin/main points at it.
function oldMjs(
  t: Parameters<typeof fixture>[0],
  content: string,
  rules: Record<string, number>
) {
  const repo = fixture(t);
  repo.write("old.mjs", content);
  repo.write(
    allowance,
    entries({ "big.ts": { [maxLines]: 1 }, "old.mjs": rules })
  );
  repo.git("add", ".");
  repo.git("commit", "-qm", "grandfather old.mjs");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stored = () =>
    JSON.parse(readFileSync(join(repo.cwd, allowance), "utf8"));
  return { ...repo, base: repo.git("rev-parse", "HEAD"), stored };
}

test("one transfer after a rename to .ts moves max-lines and drops typescript-only", (t) => {
  const { git, run, stored, base } = oldMjs(t, lines(301), {
    [only]: 1,
    [maxLines]: 1,
  });
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.equal(stored()["old.mjs"], undefined);
  assert.deepEqual(stored()["new.ts"], { [maxLines]: 1 });
  git("add", allowance);
  ok(run("--staged"));
  ok(run());
  git("commit", "-qm", "convert old.mjs");
  ok(run("--committed", base));
});

test("one transfer converts a file whose only entry is typescript-only", (t) => {
  const { git, run, stored, base } = oldMjs(t, "export const a = 1;\n", {
    [only]: 1,
  });
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.equal(stored()["old.mjs"], undefined);
  assert.equal(stored()["new.ts"], undefined);
  git("add", allowance);
  ok(run("--staged"));
  git("commit", "-qm", "convert old.mjs");
  ok(run("--committed", base));
});

test("sole typescript-only transfer refuses a dissimilar delete and add before writing", (t) => {
  const { git, run, write, cwd, base } = oldMjs(t, lines(20), { [only]: 1 });
  const path = join(cwd, allowance);
  const before = readFileSync(path, "utf8");
  git("rm", "old.mjs");
  write("new.ts", lines(20, "rewritten"));
  git("add", "new.ts");
  assert.equal(
    git("diff", "--cached", "-M", "--diff-filter=R", "--name-only"),
    ""
  );
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 1, transfer.stderr);
  assert.match(
    transfer.stderr,
    /Git must detect old\.mjs as a rename to new\.ts/
  );
  assert.equal(readFileSync(path, "utf8"), before);
  // The later checks cannot see the pairing: a hand-deleted entry passes, so the
  // transfer-time refusal is the only enforcement.
  writeFileSync(path, entries({ "big.ts": { [maxLines]: 1 } }));
  git("add", allowance);
  ok(run("--staged"));
  git("commit", "-qm", "delete old module and add unrelated TypeScript");
  ok(run("--committed", base));
});

test("sole typescript-only transfer refuses a Git rename to a non-TypeScript file", (t) => {
  const { git, run, stored } = oldMjs(t, lines(20), { [only]: 1 });
  git("mv", "old.mjs", "new.txt");
  const before = stored();
  const transfer = run("--transfer", "old.mjs", "new.txt");
  assert.equal(transfer.status, 1, transfer.stderr);
  assert.match(transfer.stderr, /destination must end in \.ts/);
  assert.deepEqual(stored(), before);
});

test("sole typescript-only transfer refuses an absent destination", (t) => {
  const { run, stored } = oldMjs(t, lines(20), { [only]: 1 });
  const before = stored();
  for (const to of ["absent.txt", "absent.ts"]) {
    const transfer = run("--transfer", "old.mjs", to);
    assert.equal(transfer.status, 1, transfer.stderr);
    assert.deepEqual(stored(), before);
  }
});

test("sole typescript-only transfer refuses the same file", (t) => {
  const { run, stored } = oldMjs(t, lines(20), { [only]: 1 });
  const before = stored();
  const transfer = run("--transfer", "old.mjs", "old.mjs");
  assert.equal(transfer.status, 1, transfer.stderr);
  assert.match(transfer.stderr, /same file/);
  assert.deepEqual(stored(), before);
});

test("transfer carries every other rule's entry to the new path", (t) => {
  const { git, run, stored } = oldMjs(t, twoViolations(301), {
    [only]: 1,
    [maxLines]: 1,
    [sloppy]: 2,
  });
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.match(transfer.stdout, /Transferred old\.mjs to new\.ts/);
  assert.deepEqual(stored()["new.ts"], { [maxLines]: 1, [sloppy]: 2 });
  assert.equal(stored()["old.mjs"], undefined);
  git("add", allowance);
  ok(run("--staged"));
});

test("a rename Git does not detect is not rescued by transfer", (t) => {
  const { git, run, write } = oldMjs(t, lines(301), {
    [only]: 1,
    [maxLines]: 1,
  });
  git("mv", "old.mjs", "new.ts");
  write("new.ts", lines(400, "rewritten"));
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.match(transfer.stdout, /Git must detect .* as a rename/);
  git("add", "new.ts", allowance);
  const staged = run("--staged");
  assert.equal(staged.status, 1, staged.stderr);
  assert.match(
    staged.stderr,
    /new\.ts:1:1: eslint\(max-lines\): allowance grew/
  );
});
