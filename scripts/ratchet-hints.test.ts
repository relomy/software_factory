import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { formatRatchetFailures } from "./ratchet-hints.ts";
import { runRatchet } from "./ratchet.ts";
import { fakeSource, v } from "./ratchet-fakes.ts";

test("failure output places one hint after failures and summary", () => {
  const output = formatRatchetFailures([
    { ...v("src/a.ts"), line: 4, column: 2, message: "new violation" },
  ]);
  assert.equal(
    output,
    "src/a.ts:4:2: eslint(max-lines): new violation\n" +
      "ratchet: 1 check failure(s)\n" +
      "ratchet hint: Split along seams; see CODING_STANDARDS.md ‘Splitting files’. Do not add an allowance entry."
  );
});

test("growth and renamed growth give concise transfer guidance once", () => {
  const failure = {
    ...v("src/new.ts"),
    message: "allowance grew from 2 to 3",
  };
  const output = formatRatchetFailures(
    [failure, failure, { ...failure, file: "src/other.ts" }],
    [{ from: "src/old.ts", to: "src/new.ts" }]
  );
  assert.equal(output.match(/ratchet hint:/g)?.length, 1);
  assert.match(output, /allowance cannot grow/);
  const { scripts } = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")
  ) as { scripts: Record<string, string> };
  const name = Object.entries(scripts).find(
    ([, command]) => command === "node scripts/ratchet-cli.ts --transfer"
  )?.[0];
  const transfer = `npm run ${name} -- <from> <to>`;
  assert.equal(transfer, "npm run ratchet:transfer -- <from> <to>");
  assert.ok(output.includes(transfer));
  assert.match(output, /docs\/ratchet-rollout\.md#transfer-shrink-report/);
});

test("non max-lines rules use the rollout fallback and hint kinds deduplicate", () => {
  const output = formatRatchetFailures([
    v("src/a.ts", "made-up/rule"),
    v("src/b.ts", "made-up/rule"),
    { ...v("src/c.ts"), message: "allowance grew from 1 to 2" },
  ]);
  assert.equal(output.match(/ratchet hint:/g)?.length, 2);
  assert.match(output, /docs\/ratchet-rollout\.md/);
  assert.ok(output.length < 1000);
});

test("full and file-list scopes format both failure kinds identically", () => {
  const violations = [v("src/new.ts"), v("src/other.ts", "made-up/rule")];
  const sources = [fakeSource(violations)];
  const full = runRatchet({
    mode: "check",
    sources,
    allowance: { "src/new.ts": { "eslint(max-lines)": 2 } },
    baseAllowance: { "src/new.ts": { "eslint(max-lines)": 1 } },
  });
  const scoped = runRatchet({
    mode: "check",
    files: ["src/new.ts", "src/other.ts"],
    sources,
    allowance: { "src/new.ts": { "eslint(max-lines)": 2 } },
    baseAllowance: { "src/new.ts": { "eslint(max-lines)": 1 } },
  });
  const output = formatRatchetFailures(full.failures);
  assert.equal(formatRatchetFailures(scoped.failures), output);
  assert.equal(output.match(/ratchet hint:/g)?.length, 2);
  assert.ok(output.length < 1000);
});

test("a new violation on a renamed target counts toward the transfer hint", () => {
  const growth = {
    ...v("src/other.ts"),
    message: "allowance grew from 1 to 2",
  };
  const output = formatRatchetFailures(
    [growth, { ...v("src/new.ts"), message: "new violation" }],
    [{ from: "src/old.ts", to: "src/new.ts" }]
  );
  assert.ok(output.includes("npm run ratchet:transfer -- <from> <to>"));
  assert.equal(
    formatRatchetFailures(
      [growth],
      [{ from: "src/x.ts", to: "src/y.ts" }]
    ).includes("ratchet:transfer"),
    false
  );
});

test("passing output has no hints", () => {
  assert.equal(formatRatchetFailures([]), "");
});
