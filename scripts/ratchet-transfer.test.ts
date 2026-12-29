// `--transfer` after a `.mjs` to `.ts` rename, through the ratchet-cli front end
// in a real repository: the stale typescript-only entry goes, every other rule's
// entry comes along, and a rename Git does not detect is not rescued.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { typedRules } from "./ratchet-new-entries.ts";
import { seededMessage } from "./ratchet-transfer.ts";
import { isRecord, readJson, readRecord } from "./test-support/json-reader.ts";
import {
  allowance,
  entries,
  fixture,
  lines,
  ok,
} from "./test-support/ratchet-rule-fixture.ts";

const only = "typescript-only";
const sloppy = "eslint(eqeqeq)";
const twoViolations = (n: number) =>
  `${lines(n - 1)}export const a = (x) => x == 1 || x == 2;\n`;

// Base commit: `old.mjs` carries the given entries; origin/main points at it.
function oldMjs(
  t: Parameters<typeof fixture>[0],
  content: string,
  rules: Record<string, number>,
) {
  const repo = fixture(t);
  repo.write("old.mjs", content);
  repo.write(allowance, entries({ "old.mjs": rules }));
  repo.git("add", ".");
  repo.git("commit", "-qm", "grandfather old.mjs");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stored = () =>
    readRecord(readFileSync(join(repo.cwd, allowance), "utf8"));
  return { ...repo, base: repo.git("rev-parse", "HEAD"), stored };
}

test("one transfer converts a file whose only entry is typescript-only", (t) => {
  const { git, run, stored, base } = oldMjs(t, "export const a = 1;\n", {
    [only]: 1,
  });
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.doesNotMatch(transfer.stdout, /seeded/);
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
    "",
  );
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 1, transfer.stderr);
  assert.match(
    transfer.stderr,
    /Git must detect old\.mjs as a rename to new\.ts/,
  );
  assert.equal(readFileSync(path, "utf8"), before);
  // The later checks cannot see the pairing: a hand-deleted entry passes, so the
  // transfer-time refusal is the only enforcement.
  writeFileSync(path, entries({}));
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
  const { git, run, stored } = oldMjs(t, twoViolations(2), {
    [only]: 1,
    [sloppy]: 2,
  });
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.match(transfer.stdout, /Transferred old\.mjs to new\.ts/);
  assert.doesNotMatch(transfer.stdout, /seeded/);
  assert.deepEqual(stored()["new.ts"], { [sloppy]: 2 });
  assert.equal(stored()["old.mjs"], undefined);
  git("add", allowance);
  ok(run("--staged"));
});

test("transfer of a file with other entries reports the typed entries it seeded", (t) => {
  const unsafe =
    'const parsed = JSON.parse("1");\nexport const n = parsed.x;\n';
  const { git, run, cwd } = oldMjs(t, twoViolations(2) + unsafe, {
    [only]: 1,
    [sloppy]: 2,
  });
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  assert.match(transfer.stdout, /Transferred old\.mjs to new\.ts/);
  const file = readJson(readFileSync(join(cwd, allowance), "utf8"));
  const entry = isRecord(file) ? file["new.ts"] : undefined;
  assert.ok(isRecord(entry), JSON.stringify(file));
  const total = Object.entries(entry)
    .filter(([rule]) => typedRules.includes(rule))
    .reduce((sum, [, n]) => sum + (typeof n === "number" ? n : 0), 0);
  assert.ok(total >= 1, JSON.stringify(entry));
  assert.match(
    transfer.stdout,
    new RegExp(
      `seeded ${total} typed entries on new\\.ts; step 3 aims for none`,
    ),
  );
});

const typedRule = typedRules[0]!;
const seededLine = (n: number) =>
  `seeded ${n} typed entries on new.ts; step 3 aims for none`;

test("seededMessage names the typed entries written, not the change in the count", () => {
  const written = (n: number) => ({ "new.ts": { [typedRule]: n } });
  assert.equal(seededMessage({}, written(3), "new.ts"), seededLine(3));
  // The live count replaced a larger and a smaller existing entry.
  assert.equal(seededMessage(written(5), written(3), "new.ts"), seededLine(3));
  assert.equal(seededMessage(written(2), written(3), "new.ts"), seededLine(3));
  // Nothing rewritten, nothing seeded.
  assert.equal(seededMessage(written(3), written(3), "new.ts"), undefined);
  assert.equal(seededMessage({}, {}, "new.ts"), undefined);
});
