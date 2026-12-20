// The seed and conversion exemptions through the ratchet-cli front end in a real
// repository, in the default, staged and committed comparisons.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  allowance,
  entries,
  fixture,
  ok,
} from "./test-support/ratchet-rule-fixture.ts";

const call = "typescript(no-unsafe-member-access)";
const only = "typescript-only";
// `parsed` is `any`: one unsafe member access, whatever the file is called.
const unsafe = 'const parsed = JSON.parse("1");\nexport const n = parsed.x;\n';
const grew = (file: string) =>
  new RegExp(`${file}:1:1: typescript\\(no-unsafe-[a-z-]+\\): allowance grew`);

type Stored = Record<string, Record<string, number>>;
const json = (value: Stored) => `${JSON.stringify(value, null, 2)}\n`;

function stored(cwd: string): Stored {
  return JSON.parse(readFileSync(join(cwd, allowance), "utf8")) as Stored;
}

// Base commit: `old.mjs` is grandfathered as JavaScript; origin/main is that commit.
function converting(t: Parameters<typeof fixture>[0]) {
  const repo = fixture(t);
  repo.write("old.mjs", unsafe);
  repo.write(
    allowance,
    entries({ "big.ts": { "test/count": 1 }, "old.mjs": { [only]: 1 } }),
  );
  repo.git("add", ".");
  repo.git("commit", "-qm", "grandfather old.mjs");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { ...repo, base: repo.git("rev-parse", "HEAD") };
}

test("a conversion renamed from .mjs seeds its typed counts and passes every comparison", (t) => {
  const { cwd, git, run, base } = converting(t);
  git("mv", "old.mjs", "new.ts");
  const transfer = run("--transfer", "old.mjs", "new.ts");
  assert.equal(transfer.status, 0, transfer.stderr);
  const seeded = stored(cwd)["new.ts"] ?? {};
  assert.ok((seeded[call] ?? 0) >= 1, JSON.stringify(seeded));
  const total = Object.values(seeded).reduce((sum, n) => sum + n, 0);
  assert.match(
    transfer.stdout,
    new RegExp(
      `seeded ${total} typed entries on new\\.ts; step 3 aims for none`,
    ),
  );
  assert.equal(stored(cwd)["old.mjs"], undefined);
  git("add", allowance);
  ok(run("--staged"));
  ok(run());
  git("commit", "-qm", "convert old.mjs");
  // The committed comparison reads HEAD, not the index: with the file out of the index, only HEAD still holds the rename.
  git("rm", "-q", "--cached", "new.ts");
  ok(run("--committed", base));
});

// The alias spelling #444 closed (the `SavedRun` form), kept split so a search for
// it finds only live uses.
const looseType = `ReturnType<typeof ${"JSON"}.parse>`;

test("an alias of any derived from JSON.parse fails lint", (t) => {
  const { run, write } = converting(t);
  write(
    "alias.ts",
    `type Loose = ${looseType};\nexport const read = (value: Loose): number => value.count;\n`,
  );
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /alias\.ts:\d+:\d+: typescript\(no-unsafe-/);
});

// The config at the base enables no typed rule; the head adds the TypeScript override.
const baseConfig = {
  plugins: ["eslint", "typescript"],
  options: { typeAware: true },
  ignorePatterns: ["node_modules/**"],
  rules: {},
};
const typedOverride = {
  files: ["**/*.ts"],
  rules: Object.fromEntries(
    ["argument", "assignment", "call", "member-access", "return"].map(
      (name) => [`typescript/no-unsafe-${name}`, "error"],
    ),
  ),
};

function seeding(t: Parameters<typeof fixture>[0]) {
  const repo = fixture(t);
  const config = (value: object) =>
    repo.write(".oxlintrc.json", `${JSON.stringify(value, null, 2)}\n`);
  config(baseConfig);
  repo.write("existing.ts", unsafe);
  // The copied portability plugin spreads a string, which the typescript plugin's default `no-misused-spread` flags.
  repo.write(
    allowance,
    entries({
      "big.ts": { "test/count": 1 },
      "scripts/test-portability.ts": { "typescript(no-misused-spread)": 1 },
    }),
  );
  repo.git("add", ".");
  repo.git("commit", "-qm", "base without typed rules");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const base = repo.git("rev-parse", "HEAD");
  config({ ...baseConfig, overrides: [typedOverride] });
  return { ...repo, config, base };
}

test("the diff that adds the typed rules seeds them, and a later diff cannot grow them", (t) => {
  const { cwd, git, run, write, base } = seeding(t);
  ok(run("--init"));
  const seed = stored(cwd)["existing.ts"] ?? {};
  assert.ok((seed[call] ?? 0) >= 1, JSON.stringify(seed));
  git("add", ".");
  ok(run("--staged"));
  ok(run());
  git("commit", "-qm", "enable the typed rules");
  ok(run("--committed", base));

  // The seed merged: the base now enables the rules, so the guard applies again.
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const merged = git("rev-parse", "HEAD");
  const seeded = stored(cwd);
  write(
    allowance,
    json({ ...seeded, "existing.ts": { [call]: (seed[call] ?? 0) + 1 } }),
  );
  const grown = run();
  assert.equal(grown.status, 1, grown.stderr);
  assert.match(grown.stderr, grew("existing.ts"));
  write("later.ts", unsafe);
  write(allowance, json({ ...seeded, "later.ts": { [call]: 1 } }));
  git("add", ".");
  git("commit", "-qm", "list a new file after the seed");
  const later = run("--committed", merged);
  assert.equal(later.status, 1, later.stderr);
  assert.match(later.stderr, grew("later.ts"));
});
