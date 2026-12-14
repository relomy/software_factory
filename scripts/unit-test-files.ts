// Which test files `npm run test:unit` runs and which `npm run test:mutation-tool`
// runs. The mutation tool's own tests travel with the mutation tool (docs/mutation-testing.md):
// they run before `npm run mutation:*` and in CI when the tool changes, not in the general suite.
// This is the one named exception, not a tier: any other test file is in the general suite.
import { globSync } from "node:fs";

export const UNIT_TEST_GLOBS = [
  "coordinator/*.test.mjs",
  "coordinator/*.test.ts",
  "scripts/*.test.mjs",
  "scripts/*.test.ts",
];

// Every test whose subject is `scripts/mutation.ts`, its split folder `scripts/mutation/`,
// the Stryker runner plugin or their fixtures. `scripts/hang-bounds.test.ts` is not here: its
// subject is the bound policy, which every mutation subject uses.
// scripts/unit-test-files.test.ts fails on a `scripts/mutation*` test file missing from this list.
export const MUTATION_TOOL_TESTS = [
  "scripts/mutation-node-runner.test.ts",
  "scripts/mutation-orchestration.test.mjs",
  "scripts/mutation-report-baseline.test.ts",
  "scripts/mutation-report-scoring.test.ts",
  "scripts/mutation-run.test.ts",
  "scripts/mutation-snapshot-entries.test.ts",
  "scripts/mutation-snapshot-paths.test.ts",
  "scripts/mutation-snapshot-selection.test.ts",
  "scripts/mutation.test.mjs",
];

export type UnitTestSet = "general" | "mutation-tool";

// Files in glob order (each glob sorted), as the shell expanded the globs before the split.
export function unitTestFiles(
  set: UnitTestSet,
  root = process.cwd(),
): string[] {
  const all = UNIT_TEST_GLOBS.flatMap((pattern) =>
    globSync(pattern, { cwd: root }).sort(),
  );
  for (const file of MUTATION_TOOL_TESTS) {
    if (!all.includes(file))
      throw new Error(
        `mutation tool test file not found: ${file} (update MUTATION_TOOL_TESTS in scripts/unit-test-files.ts)`,
      );
  }
  const tool = new Set(MUTATION_TOOL_TESTS);
  return all.filter((file) => tool.has(file) === (set === "mutation-tool"));
}

if (import.meta.main) {
  const set = process.argv[2];
  if (
    process.argv.length !== 3 ||
    (set !== "general" && set !== "mutation-tool")
  ) {
    console.error(
      "usage: node scripts/unit-test-files.ts general|mutation-tool",
    );
    process.exitCode = 2;
  } else {
    console.log(unitTestFiles(set).join("\n"));
  }
}
