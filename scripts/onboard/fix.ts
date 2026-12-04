// Fix mode of the onboarding command, private to `scripts/onboard.ts`: it turns each missing piece of the assessment
// into a write, and reports the piece as fixed, or blocked with the reason. Identities follow #672: the App
// installation token creates labels (create only, never rename or delete); the operator's gh sets the secret; the
// forwarder is committed by the operator and its pull request opened by the App (`./forwarder.ts`).
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Gh, Mint, Piece } from "../onboard.ts";
import { openForwarderPullRequest, type ForwarderState } from "./forwarder.ts";

async function createLabels(
  repository: string,
  labels: string[],
  { gh, mint }: { gh: Gh; mint: Mint }
): Promise<Piece> {
  const created: string[] = [];
  let label = "the installation token";
  try {
    const token = await mint({ issues: "write" });
    for (label of labels) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- One label at a time, so a failure names what was created.
      await gh(["label", "create", label, "--repo", repository], {
        env: { GH_TOKEN: token },
      });
      created.push(label);
    }
  } catch (error) {
    // gh's and the minting module's errors name the call and GitHub's answer; the token is only in gh's env.
    return {
      piece: "request-labels",
      status: "blocked",
      detail: `created ${created.join(", ") || "none"}; ${label}: ${(error as Error).message}`,
      hint: "Fix the cause, then run the command again; it creates only the labels still missing",
    };
  }
  return {
    piece: "request-labels",
    status: "fixed",
    detail: `created ${labels.join(", ")}`,
  };
}

const DISPATCH_SECRET = "FACTORY_DISPATCH_TOKEN";
const TOKEN_FILE = "~/.config/software-factory/dispatch-token";
const CREATE_TOKEN = `Create a fine-grained personal access token at https://github.com/settings/personal-access-tokens/new (resource owner relomy, only relomy/software_factory, repository permission Actions: read and write, no expiration), save it to ${TOKEN_FILE}, run chmod 600 ${TOKEN_FILE}, then run this command again; docs/ci.md explains creating and rotating it`;

function blocked(detail: string, hint: string): Piece {
  return { piece: "dispatch-secret", status: "blocked", detail, hint };
}

// The shared dispatch token file, or why it cannot be used. Owner-only, like an SSH key, and never echoed.
export async function dispatchToken() {
  const file = join(homedir(), ".config", "software-factory", "dispatch-token");
  let mode: number;
  try {
    mode = (await stat(file)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return blocked(`${TOKEN_FILE} does not exist`, CREATE_TOKEN);
  }
  if (mode & 0o077)
    return blocked(
      `${TOKEN_FILE} has mode 0${mode.toString(8)}; other accounts may read it`,
      `Run chmod 600 ${TOKEN_FILE}, then run this command again`
    );
  const value = (await readFile(file, "utf8")).trim();
  return value ? { value } : blocked(`${TOKEN_FILE} is empty`, CREATE_TOKEN);
}

// The value goes to gh on stdin only: never in argv, never in the report. `./refresh.ts` re-sets it the same way.
export async function setDispatchSecret(
  repository: string,
  gh: Gh
): Promise<Piece> {
  const token = await dispatchToken();
  if (!("value" in token)) return token;
  try {
    await gh(["secret", "set", DISPATCH_SECRET, "--repo", repository], {
      input: token.value,
    });
  } catch (error) {
    return blocked(
      `setting ${DISPATCH_SECRET}: ${(error as Error).message}`,
      `Check the operator's gh may write ${repository}'s Actions secrets (gh auth status), then run this command again`
    );
  }
  return {
    piece: "dispatch-secret",
    status: "fixed",
    detail: `${DISPATCH_SECRET} set from the shared dispatch token file`,
  };
}

export async function fixPieces(
  repository: string,
  pieces: Piece[],
  {
    gh,
    mint,
    labels,
    forwarder,
  }: { gh: Gh; mint: Mint; labels: string[]; forwarder?: ForwarderState }
) {
  const fixed: Piece[] = [];
  for (const piece of pieces) {
    // oxlint-disable eslint/no-await-in-loop -- Writes run in report order.
    if (piece.status !== "missing") fixed.push(piece);
    else if (piece.piece === "request-labels")
      fixed.push(await createLabels(repository, labels, { gh, mint }));
    else if (piece.piece === "dispatch-secret")
      fixed.push(await setDispatchSecret(repository, gh));
    // Without state the assessment found an open onboarding pull request: nothing to write.
    else if (piece.piece === "forwarder-workflow" && forwarder)
      fixed.push(
        await openForwarderPullRequest(repository, forwarder, { gh, mint })
      );
    else fixed.push(piece);
    // oxlint-enable eslint/no-await-in-loop
  }
  return fixed;
}
