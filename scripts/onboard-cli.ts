// `npm run onboard -- <owner/repo> [--check] [--json]`: fixes what is missing (or, with `--check`, only reports it),
// prints the onboarding report (`scripts/onboard.ts`) and sets the exit code: 1 when any piece is blocked, or, with
// `--check`, missing; 0 otherwise; 2 for a usage error. `npm run onboard -- --refresh-secrets [--json]` re-sets the
// dispatch secret on every Served repository with a forwarder: 0 unless anything is blocked.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createGhRunner } from "../coordinator/gh.ts";
import {
  dispatchTokenPath,
  onboard,
  refreshPasses,
  refreshSecrets,
  reportPasses,
  type Fetch,
  type Gh,
  type RefreshReport,
  type Report,
} from "./onboard.ts";
import { isRepositoryName } from "./repository-name.ts";

const USAGE =
  "Usage: npm run onboard -- <owner/repo> [--check] [--json]\n       npm run onboard -- --refresh-secrets [--json]\n";
const STOPPED =
  "stopped: fix the first problem above, then run the command again";

function format({ repository, mode, pieces, stopped }: Report) {
  const lines = [`Onboarding ${mode} for ${repository}`];
  for (const { piece, status, detail, hint } of pieces) {
    lines.push(`${status.padEnd(8)} ${piece}: ${detail}`);
    if (hint) lines.push(`         fix: ${hint}`);
  }
  if (stopped) lines.push(STOPPED);
  return `${lines.join("\n")}\n`;
}

function formatRefresh({ repositories, stopped }: RefreshReport) {
  const lines = ["Onboarding refresh-secrets for the Served repositories"];
  for (const { repository, onboarded, piece } of repositories) {
    const status =
      onboarded || piece.status === "blocked"
        ? piece.status.padEnd(8)
        : "not onboarded";
    lines.push(`${status} ${repository}: ${piece.detail}`);
    if (piece.hint) lines.push(`         fix: ${piece.hint}`);
  }
  if (stopped) {
    lines.push(`blocked  ${stopped.piece}: ${stopped.detail}`);
    if (stopped.hint) lines.push(`         fix: ${stopped.hint}`);
    lines.push(STOPPED);
  } else if (!repositories.length) lines.push("no Served repository found");
  return `${lines.join("\n")}\n`;
}

export async function runOnboardCli(
  args: string[],
  {
    gh,
    fetch,
    dispatchTokenFile,
    write,
  }: {
    gh: Gh;
    fetch: Fetch;
    dispatchTokenFile: string;
    write: (text: string) => void;
  },
) {
  const flags = args.filter((arg) => arg.startsWith("--"));
  const [repository, ...extra] = args.filter((arg) => !arg.startsWith("--"));
  const json = flags.includes("--json");
  if (flags.includes("--refresh-secrets")) {
    if (
      repository ||
      flags.some((flag) => !["--refresh-secrets", "--json"].includes(flag))
    ) {
      write(USAGE);
      return 2;
    }
    const report = await refreshSecrets({ gh, fetch, dispatchTokenFile });
    write(
      json
        ? `${JSON.stringify(report, undefined, 2)}\n`
        : formatRefresh(report),
    );
    return refreshPasses(report) ? 0 : 1;
  }
  if (
    !repository ||
    !isRepositoryName(repository) ||
    extra.length ||
    flags.some((flag) => !["--check", "--json"].includes(flag))
  ) {
    write(USAGE);
    return 2;
  }
  const report = await onboard(
    repository,
    flags.includes("--check") ? "check" : "fix",
    { gh, fetch, dispatchTokenFile },
  );
  write(json ? `${JSON.stringify(report, undefined, 2)}\n` : format(report));
  return reportPasses(report) ? 0 : 1;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runOnboardCli(process.argv.slice(2), {
    gh: createGhRunner(),
    fetch: globalThis.fetch,
    dispatchTokenFile: dispatchTokenPath(homedir()),
    write: (text) => process.stdout.write(text),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : "Onboarding failed",
      );
      process.exitCode = 1;
    });
}
