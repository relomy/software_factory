// Proves that a test split, move or rename lost no test:
//   node scripts/test-inventory.ts [--base <ref>] [--pure-move] [paths or globs...]
// Compares the inventory (full test name plus outcome) at the base ref with the
// working tree. Give the old and the new paths when files were renamed or split.
import { parseArgs } from "node:util";
import { runTestInventory } from "./test-inventory-run.ts";

const USAGE = `usage: node scripts/test-inventory.ts [--base <ref>] [--pure-move] [paths or globs...]
  --base <ref>  ref to compare against (default origin/main)
  --pure-move   also require every added line to match a removed line,
                ignoring import and blank lines and a leading "export "
  no paths      compares the whole unit suite`;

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
    console.error(`${(error as Error).message}\n${USAGE}`);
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
    console.error(`test-inventory: ${(error as Error).message}`);
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
