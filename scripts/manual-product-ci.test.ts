import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

test("manual product CI uses the reviewed revision on the dedicated runner", () => {
  const workflow = readFileSync(
    ".github/workflows/manual-product-ci.yml",
    "utf8",
  );
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /pull_request:/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(
    workflow,
    /runs-on: \[self-hosted, macOS, ARM64, software-factory-ci\]/,
  );
  assert.match(workflow, /b41d6639d4beb216f43824e31f40cd9da4d8b5c0/);
  assert.match(workflow, /persist-credentials: false/);
  const product = readFileSync("scripts/manual-product-ci.sh", "utf8");
  assert.match(product, /npm run format:check/);
  assert.match(
    product,
    /node --test --test-reporter=spec coordinator\/\*\.test\.mjs scripts\/\*\.test\.mjs/,
  );
});
