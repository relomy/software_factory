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
  const check = (env: Record<string, string>) =>
    spawnSync(process.execPath, ["scripts/ratchet-cli.ts"], {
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
  const { git, check, cwd } = grownSinceBase(t);
  git("commit", "-q", "--allow-empty", "-m", "nothing");
  const result = spawnSync(
    process.execPath,
    ["scripts/ratchet-cli.ts", "--staged"],
    {
      cwd,
      encoding: "utf8",
      env: { ...singleThreadedOxlint, FACTORY_DIFF_BASE: "no-such-commit" },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(check({}).status, 0);
});
