// Files with no content at the merge-base, through the ratchet-cli front end in
// the default, staged and committed comparisons: a stale base entry, a new file,
// a rename below the similarity threshold, and Allowance-only edits.
import assert from "node:assert/strict";
import test from "node:test";
import {
  allowance,
  entries,
  fixture,
  lines,
  ok,
  rule,
} from "./test-support/ratchet-count-fixture.ts";

const noBase = (lineCount: number, file: string) =>
  new RegExp(
    `${file}:1:1: eslint\\(max-lines\\): ${lineCount} lines and no content at the merge-base`
  );
const growthEntry = (file: string) =>
  new RegExp(`${file}:1:1: eslint\\(max-lines\\): allowance grew`);

// The base Allowance already lists `gone.ts`, which has no file at the base.
function staleFixture(t: Parameters<typeof fixture>[0]) {
  const repo = fixture(t);
  const staleEntries = entries({
    "big.ts": { [rule]: 1 },
    "gone.ts": { [rule]: 1 },
  });
  repo.write(allowance, staleEntries);
  repo.git("commit", "-qam", "list a file that does not exist");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { ...repo, base: repo.git("rev-parse", "HEAD") };
}

test("a new untracked file at a stale base entry fails the default check", (t) => {
  const { write, run } = staleFixture(t);
  write("gone.ts", lines(500));
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, noBase(500, "gone.ts"));
  write("gone.ts", lines(300));
  ok(run());
});

test("a new file at a stale base entry fails the staged check", (t) => {
  const { git, write, run } = staleFixture(t);
  write("gone.ts", lines(500));
  git("add", "gone.ts");
  const result = run("--staged");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, noBase(500, "gone.ts"));
});

test("a new file at a stale base entry fails the committed check", (t) => {
  const { git, write, run, base } = staleFixture(t);
  write("gone.ts", lines(500));
  git("add", "gone.ts");
  git("commit", "-qm", "add the file");
  const result = run("--committed", base);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, noBase(500, "gone.ts"));
});

test("a new file with a new entry fails the Allowance growth guard in every comparison", (t) => {
  const { git, write, run, base } = fixture(t);
  write("new.ts", lines(301));
  write(
    allowance,
    entries({ "big.ts": { [rule]: 1 }, "new.ts": { [rule]: 1 } })
  );
  const checked = run();
  assert.equal(checked.status, 1, checked.stderr);
  assert.match(checked.stderr, growthEntry("new.ts"));
  git("add", "new.ts", allowance);
  git("commit", "-qm", "add a new file and an entry");
  const committed = run("--committed", base);
  assert.equal(committed.status, 1, committed.stderr);
  assert.match(committed.stderr, growthEntry("new.ts"));
  assert.doesNotMatch(committed.stderr, /no content at the merge-base/);
});

test("a rename below the similarity threshold gets no free pass in every comparison", (t) => {
  const { git, write, run, base } = fixture(t);
  git("rm", "-q", "big.ts");
  write("moved.ts", lines(400, "unrelated"));
  write(allowance, entries({ "moved.ts": { [rule]: 1 } }));
  const checked = run();
  assert.equal(checked.status, 1, checked.stderr);
  assert.match(checked.stderr, growthEntry("moved.ts"));
  git("add", "moved.ts", allowance);
  git("commit", "-qm", "move below the threshold");
  const committed = run("--committed", base);
  assert.equal(committed.status, 1, committed.stderr);
  assert.match(committed.stderr, growthEntry("moved.ts"));
});

test("an Allowance-only edit passes unless it lists a file the base did not", (t) => {
  const { git, write, run, base } = fixture(t);
  write(allowance, entries({ "big.ts": { [rule]: 1 } }) + "\n");
  ok(run());
  git("commit", "-qam", "reformat the allowance");
  ok(run("--committed", base));
  write("other.ts", lines(400));
  git("add", "other.ts");
  git("commit", "-qm", "add a long file");
  const checkedBase = git("rev-parse", "HEAD");
  write(
    allowance,
    entries({ "big.ts": { [rule]: 1 }, "other.ts": { [rule]: 1 } })
  );
  git("commit", "-qam", "list it");
  const result = run("--committed", checkedBase);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, growthEntry("other.ts"));
});
