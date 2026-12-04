// `npm run onboard -- <owner/repo> [--check] [--json]`: fixes what is missing (or, with `--check`, only reports it),
// prints the onboarding report (`scripts/onboard.ts`) and sets the exit code: 0 when every piece is present or fixed,
// 1 when any is missing or blocked, 2 for a usage error.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createGhRunner } from "../coordinator/gh.ts";
import {
  onboard,
  reportPasses,
  type Fetch,
  type Gh,
  type Report,
} from "./onboard.ts";

const USAGE = "Usage: npm run onboard -- <owner/repo> [--check] [--json]\n";

function format({ repository, mode, pieces, stopped }: Report) {
  const lines = [`Onboarding ${mode} for ${repository}`];
  for (const { piece, status, detail, hint } of pieces) {
    lines.push(`${status.padEnd(8)} ${piece}: ${detail}`);
    if (hint) lines.push(`         fix: ${hint}`);
  }
  if (stopped)
    lines.push(
      "stopped: fix the first problem above, then run the command again"
    );
  return `${lines.join("\n")}\n`;
}

export async function runOnboardCli(
  args: string[],
  { gh, fetch, write }: { gh: Gh; fetch: Fetch; write: (text: string) => void }
) {
  const flags = args.filter((arg) => arg.startsWith("--"));
  const [repository, ...extra] = args.filter((arg) => !arg.startsWith("--"));
  if (
    !repository ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
    extra.length ||
    flags.some((flag) => !["--check", "--json"].includes(flag))
  ) {
    write(USAGE);
    return 2;
  }
  const report = await onboard(
    repository,
    flags.includes("--check") ? "check" : "fix",
    { gh, fetch }
  );
  write(
    flags.includes("--json")
      ? `${JSON.stringify(report, undefined, 2)}\n`
      : format(report)
  );
  return reportPasses(report) ? 0 : 1;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runOnboardCli(process.argv.slice(2), {
    gh: createGhRunner(),
    fetch: globalThis.fetch,
    write: (text) => process.stdout.write(text),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : "Onboarding failed"
      );
      process.exitCode = 1;
    });
}
