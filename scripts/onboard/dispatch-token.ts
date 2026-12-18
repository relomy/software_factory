// The shared dispatch token of the onboarding command, private to `scripts/onboard.ts` and shared by its fix mode
// (`./fix.ts`) and `--refresh-secrets` (`./refresh.ts`): the token file, read and checked once per run, and the
// `FACTORY_DISPATCH_TOKEN` secret set from it with the operator's gh. The file's path is injected, so no caller reads
// `HOME` here; the command line passes `dispatchTokenPath(homedir())`.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Gh, Piece } from "../onboard.ts";
import { isMissing } from "../../coordinator/missing-file.ts";

export const DISPATCH_SECRET = "FACTORY_DISPATCH_TOKEN";

/** The shared dispatch token file under a home directory. */
export const dispatchTokenPath = (home: string) =>
  join(home, ".config", "software-factory", "dispatch-token");

const createToken = (file: string) =>
  `Create a fine-grained personal access token at https://github.com/settings/personal-access-tokens/new (resource owner relomy, only relomy/factory_ops, repository permission Actions: read and write, no expiration), save it to ${file}, run chmod 600 ${file}, then run this command again; docs/dispatch-token.md explains creating and rotating it`;

function blocked(detail: string, hint: string): Piece {
  return { piece: "dispatch-secret", status: "blocked", detail, hint };
}

// The token in the file, or why it cannot be used. Owner-only, like an SSH key, and never echoed.
export async function readDispatchToken(
  file: string,
): Promise<{ value: string } | Piece> {
  let mode: number;
  try {
    mode = (await stat(file)).mode & 0o777;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return blocked(`${file} does not exist`, createToken(file));
  }
  if (mode & 0o077)
    return blocked(
      `${file} has mode 0${mode.toString(8)}; other accounts may read it`,
      `Run chmod 600 ${file}, then run this command again`,
    );
  const value = (await readFile(file, "utf8")).trim();
  return value ? { value } : blocked(`${file} is empty`, createToken(file));
}

// The value goes to gh on stdin only: never in argv, never in the report.
export async function setDispatchSecret(
  repository: string,
  { gh, token }: { gh: Gh; token: string },
): Promise<Piece> {
  try {
    await gh(["secret", "set", DISPATCH_SECRET, "--repo", repository], {
      input: token,
    });
  } catch (error) {
    return blocked(
      `setting ${DISPATCH_SECRET}: ${(error as Error).message}`,
      `Check the operator's gh may write ${repository}'s Actions secrets (gh auth status), then run this command again`,
    );
  }
  return {
    piece: "dispatch-secret",
    status: "fixed",
    detail: `${DISPATCH_SECRET} set from the shared dispatch token file`,
  };
}
