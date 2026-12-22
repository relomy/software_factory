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

// Part `part` of `count` (both counted from 1): every `count`-th file, starting
// at the part's own position. The parts together hold each file once. There is
// no list of files or timings to keep: a file's part follows from its place in
// the sorted list, and a third part is a change of the count.
export function unitTestPart(
  files: string[],
  part: number,
  count: number,
): string[] {
  if (
    !Number.isSafeInteger(part) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    part < 1 ||
    part > count
  ) {
    throw new Error(
      `part ${part} of ${count}: both must be whole numbers, with 1 <= part <= count`,
    );
  }
  return files.filter((_, index) => index % count === part - 1);
}

const USAGE =
  "usage: node scripts/unit-test-files.ts general|mutation-tool, or general <part> <count>";

function selection(argv: string[]): string[] | undefined {
  const [set, part, count] = argv;
  if (argv.length === 1 && (set === "general" || set === "mutation-tool")) {
    return unitTestFiles(set);
  }
  if (
    argv.length === 3 &&
    set === "general" &&
    /^[1-9]\d{0,8}$/.test(part!) &&
    /^[1-9]\d{0,8}$/.test(count!) &&
    Number(part) <= Number(count)
  ) {
    return unitTestPart(unitTestFiles(set), Number(part), Number(count));
  }
  return undefined;
}

if (import.meta.main) {
  const files = selection(process.argv.slice(2));
  if (files === undefined) {
    console.error(USAGE);
    process.exitCode = 2;
  } else if (files.length === 0) {
    // A job that ran no tests must not pass.
    console.error("no test files in this part");
    process.exitCode = 2;
  } else {
    console.log(files.join("\n"));
  }
}
