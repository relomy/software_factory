// Proves that a test split, move or rename lost no test:
//   node scripts/test-inventory.ts [--base <ref>] [--pure-move] [paths or globs...]
// Compares the inventory (full test name plus outcome) at the base ref with the
// working tree. Give the old and the new paths when files were renamed or split.
// --pure-move ignores leading whitespace while matching lines, but reports
// unmatched lines as they appear in the file.
// The final output line is RESULT: PASS, RESULT: FAIL (exit 1): <reasons>, or
// RESULT: ERROR (exit 2): <message>, so tail -1 retains the outcome.
import { parseArgs } from "node:util";
import { runTestInventory } from "./test-inventory-run.ts";

const USAGE = `usage: node scripts/test-inventory.ts [--base <ref>] [--pure-move] [paths or globs...]
  --base <ref>  ref to compare against (default origin/main)
  --pure-move   also require every added line to match a removed line,
                ignoring leading whitespace, import and blank lines, and a
                leading "export "
  no paths      compares the whole unit suite
  output ends with a RESULT line stating PASS, FAIL with reasons, or ERROR`;

function oneLineMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("; ");
}

function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        base: { type: "string", default: "origin/main" },
        "pure-move": { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `${message}\n${USAGE}\nRESULT: ERROR (exit 2): ${oneLineMessage(error)}`
    );
    return 2;
  }
  if (parsed.values.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const { exitCode, output } = runTestInventory({
      cwd: process.cwd(),
      baseRef: parsed.values.base,
      patterns: parsed.positionals,
      pureMove: parsed.values["pure-move"],
    });
    process.stdout.write(output);
    return exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `test-inventory: ${message}\nRESULT: ERROR (exit 2): ${oneLineMessage(error)}`
    );
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
