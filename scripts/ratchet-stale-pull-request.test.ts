// A pull request branched before the default branch moved: the committed
// comparison reads the merge-base of the comparison revision and HEAD, so what
// main changed after the branch point is not charged to the pull request. Real
// repositories through the ratchet-cli front end.
import assert from "node:assert/strict";
import test from "node:test";
import {
  allowance,
  entries,
  fixture,
  grew,
  lines,
  ok,
  rule,
} from "./test-support/ratchet-count-fixture.ts";

// The base commit lists `big.ts` at 320 lines (the branch point). `pr` branches
// from it and adds an unrelated commit; main then moves on with `moveMain`.
function stalePullRequest(
  t: Parameters<typeof fixture>[0],
  moveMain: (repo: ReturnType<typeof fixture>) => void
) {
  const repo = fixture(t);
  repo.write("big.ts", lines(320));
  repo.git("commit", "-qam", "branch point");
  repo.git("checkout", "-q", "-b", "pr");
  repo.write("unrelated.ts", lines(5));
  repo.git("add", "unrelated.ts");
  repo.git("commit", "-qm", "an unrelated change");
  repo.git("checkout", "-q", "main");
  moveMain(repo);
  const tip = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-q", "pr");
  return { ...repo, tip };
}

test("a file main shrank after the branch point is not charged to the pull request", (t) => {
  const { run, tip } = stalePullRequest(t, (main) => {
    main.write("big.ts", lines(310));
    main.git("commit", "-qam", "main shrinks big.ts");
  });
  ok(run("--committed", tip));
});

test("a pull request that grows a file past its merge-base still fails", (t) => {
  const { git, write, run, tip } = stalePullRequest(t, (main) => {
    main.write("big.ts", lines(310));
    main.git("commit", "-qam", "main shrinks big.ts");
  });
  write("big.ts", lines(330));
  git("commit", "-qam", "grow past the branch point");
  const result = run("--committed", tip);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, grew(320, 330));
});

test("an Allowance entry main removed after the branch point is not charged to the pull request", (t) => {
  const { run, tip } = stalePullRequest(t, (main) => {
    main.write("big.ts", lines(200));
    main.write(allowance, entries({}));
    main.git("commit", "-qam", "main graduates big.ts");
  });
  ok(run("--committed", tip));
});

test("a pull request that adds an Allowance entry still fails the growth guard", (t) => {
  const { git, write, run, tip } = stalePullRequest(t, (main) => {
    main.write("big.ts", lines(200));
    main.write(allowance, entries({}));
    main.git("commit", "-qam", "main graduates big.ts");
  });
  write("other.ts", lines(400));
  write(
    allowance,
    entries({ "big.ts": { [rule]: 1 }, "other.ts": { [rule]: 1 } })
  );
  git("add", "other.ts");
  git("commit", "-qam", "list a new long file");
  const result = run("--committed", tip);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /other\.ts:1:1: eslint\(max-lines\): allowance grew/
  );
});

test("a comparison that is an ancestor of HEAD, as on a push to main, is used as is", (t) => {
  const { git, write, run, base } = fixture(t);
  write("big.ts", lines(302));
  git("commit", "-qam", "grow");
  const over = run("--committed", base);
  assert.equal(over.status, 1, over.stderr);
  assert.match(over.stderr, grew(301, 302));
  write("big.ts", lines(301, "other"));
  git("commit", "-qam", "back to the base length");
  ok(run("--committed", base));
});
