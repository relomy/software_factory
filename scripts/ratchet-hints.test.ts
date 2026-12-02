import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { formatRatchetFailures } from "./ratchet-hints.ts";
import { runRatchet } from "./ratchet.ts";
import { fakeSource, v } from "./ratchet-fakes.ts";
import type { Failure } from "./ratchet.ts";

function violation(file: string, ruleId?: string): Failure {
  return { ...v(file, ruleId), kind: "violation" };
}

function growth(file: string): Failure {
  return {
    ...v(file),
    kind: "growth",
    message: "allowance grew from 2 to 3",
  };
}

// Everything after the `ratchet: N check failure(s)` summary line.
function hintBlock(output: string): string {
  const lines = output.split("\n");
  return lines
    .slice(lines.findIndex((l) => l.startsWith("ratchet: ")) + 1)
    .join("\n");
}

test("failure output places one hint after failures and summary", () => {
  const output = formatRatchetFailures([
    { ...violation("src/a.ts"), line: 4, column: 2, message: "new violation" },
  ]);
  assert.equal(
    output,
    "src/a.ts:4:2: eslint(max-lines): new violation\n" +
      "ratchet: 1 check failure(s)\n" +
      "ratchet hint: Split along seams; see CODING_STANDARDS.md ‘Splitting files’. Do not add an allowance entry."
  );
});

test("growth and renamed growth give concise transfer guidance once", () => {
  const failure = growth("src/new.ts");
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
    violation("src/a.ts", "made-up/rule"),
    violation("src/b.ts", "made-up/rule"),
    growth("src/c.ts"),
  ]);
  assert.equal(output.match(/ratchet hint:/g)?.length, 2);
  assert.match(output, /docs\/ratchet-rollout\.md/);
  assert.ok(hintBlock(output).length < 1000);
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
  assert.ok(hintBlock(output).length < 1000);
});

test("a new violation on a renamed target counts toward the transfer hint", () => {
  const grew = growth("src/other.ts");
  const output = formatRatchetFailures(
    [grew, { ...violation("src/new.ts"), message: "new violation" }],
    [{ from: "src/old.ts", to: "src/new.ts" }]
  );
  assert.ok(output.includes("npm run ratchet:transfer -- <from> <to>"));
  assert.equal(
    formatRatchetFailures(
      [grew],
      [{ from: "src/x.ts", to: "src/y.ts" }]
    ).includes("ratchet:transfer"),
    false
  );
});

test("the hint block stays under 1100 characters in the worst case", () => {
  const output = formatRatchetFailures(
    [violation("src/new.ts"), growth("src/new.ts")],
    [{ from: "src/old.ts", to: "src/new.ts" }]
  );
  const block = hintBlock(output);
  assert.equal(block.match(/ratchet hint:/g)?.length, 2);
  assert.ok(block.includes("ratchet:transfer"));
  assert.ok(block.length < 1000);

  const renames = ["a", "b", "c", "d"].map((n) => ({
    from: `packages/some/long/directory/${n}-old-module.ts`,
    to: `packages/some/long/directory/${n}-new-module.ts`,
  }));
  const allowance = Object.fromEntries(
    renames.map(({ from }) => [from, { "eslint(max-lines)": 2 }])
  );
  const worst = hintBlock(
    formatRatchetFailures(
      [
        violation("src/other.ts"),
        growth(renames[0]!.to),
        ...renames.map(({ to }) => violation(to)),
      ],
      renames,
      allowance
    )
  );
  assert.equal(worst.match(/ratchet hint:/g)?.length, 3);
  assert.ok(worst.length < 1100);
});

test("a lone new violation on a renamed grandfathered file gets the transfer hint", () => {
  const rename = { from: "src/old.ts", to: "src/new.ts" };
  const allowance = { "src/old.ts": { "eslint(max-lines)": 2 } };
  const output = formatRatchetFailures(
    [violation("src/new.ts")],
    [rename],
    allowance
  );
  assert.ok(
    output.includes("npm run ratchet:transfer -- src/old.ts src/new.ts")
  );
  assert.match(output, /docs\/ratchet-rollout\.md#transfer-shrink-report/);
  assert.equal(output.match(/ratchet:transfer/g)?.length, 1);
  assert.doesNotMatch(output, /Split along seams/);
  assert.ok(output.indexOf("ratchet: 1 check") < output.indexOf("transfer --"));
  const plain = formatRatchetFailures([violation("src/new.ts")], [rename], {});
  assert.doesNotMatch(plain, /ratchet:transfer/);
  assert.match(plain, /Split along seams/);
});

test("hints key off the failure kind, not the message text", () => {
  const output = formatRatchetFailures([
    { ...violation("src/a.ts"), message: "allowance grew from 1 to 2" },
  ]);
  assert.doesNotMatch(output, /allowance cannot grow/);
});

test("passing output has no hints", () => {
  assert.equal(formatRatchetFailures([]), "");
});

test("a grown max-lines allowance points at the seam folders for its file", () => {
  const output = formatRatchetFailures([growth("coordinator/publication.ts")]);
  const lines = output.split("\n");
  assert.equal(
    lines[0],
    "coordinator/publication.ts:1:1: eslint(max-lines): allowance grew from 2 to 3"
  );
  assert.match(hintBlock(output), /An allowance cannot grow/);
  assert.ok(
    lines.includes(
      "  Make room by splitting along a seam: a public module (passes Design checks) or a private module in coordinator/publication/ (imported only by coordinator/publication.ts)."
    )
  );
  assert.ok(
    lines.includes(
      "  Parent exports stay unchanged. See CODING_STANDARDS.md#splitting-files."
    )
  );
});

test("a grown max-lines allowance on a test file points at test seams, not a folder", () => {
  const output = formatRatchetFailures([
    growth("coordinator/publication.test.mjs"),
  ]);
  assert.match(output, /splitting coordinator\/publication\.test\.mjs along/);
  assert.doesNotMatch(output, /publication\.test\//);
  assert.doesNotMatch(output, /Parent exports/);
});

test("a grown allowance for another rule gets no seam pointer", () => {
  const output = formatRatchetFailures([
    { ...growth("src/a.ts"), rule: "eslint(no-console)" },
  ]);
  assert.doesNotMatch(output, /splitting-files/);
});
