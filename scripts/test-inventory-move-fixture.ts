// Helpers for the move proof tests: a fixture repository, a pair, and the
// entry the test-inventory command line uses.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { fixtureRepo, type Fixture } from "./test-inventory-fixture.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import {
  runTestInventory,
  type InventoryOptions,
} from "./test-inventory-run.ts";

export function fixture(t: TestContext, base: Record<string, string>): Fixture {
  const f = fixtureRepo(base);
  t.after(() => f.dispose());
  return f;
}

export function prove(
  f: Fixture,
  pairs: PairSpec[],
  patterns: string[] = [],
  extra: Partial<
    Pick<InventoryOptions, "stripTypes" | "pureMove" | "summary" | "noAdvisory">
  > = {},
) {
  return runTestInventory({
    cwd: f.root,
    baseRef: "HEAD",
    patterns,
    pureMove: false,
    pairs,
    ...extra,
  });
}

export function pair(
  base: string,
  head: string,
  rest: Partial<PairSpec> = {},
): PairSpec {
  return {
    base,
    head,
    symbols: [],
    tests: [],
    blocks: [],
    renames: [],
    ...rest,
  };
}

export const lastLine = (output: string) => output.trimEnd().split("\n").at(-1);

/** The run passed; `advisory` is the count the final line must show. */
export function passes(output: string, exitCode: number, advisory = 0) {
  assert.equal(exitCode, 0, output);
  assert.equal(
    lastLine(output),
    advisory > 0 ? `RESULT: PASS (${advisory} advisory)` : "RESULT: PASS",
  );
}
