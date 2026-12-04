// Fix mode of the onboarding command, private to `scripts/onboard.ts`: it turns each missing piece of the assessment
// into a write, and reports the piece as fixed, or blocked with the reason. Identities follow #672: the App
// installation token creates labels (create only, never rename or delete); the operator's gh sets the secret; the
// forwarder is committed by the operator and its pull request opened by the App (`./forwarder.ts`).
import type { Gh, Mint, Piece } from "../onboard.ts";
import { readDispatchToken, setDispatchSecret } from "./dispatch-token.ts";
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

// Each missing piece written, in report order. A missing secret needs the shared dispatch token file, read before
// any write: missing, unsafe or empty, it blocks the secret with how to fix it, and the fix stops with nothing
// written, so the operator fixes the first problem first.
export async function fixPieces(
  repository: string,
  pieces: Piece[],
  {
    gh,
    mint,
    labels,
    forwarder,
    dispatchTokenFile,
  }: {
    gh: Gh;
    mint: Mint;
    labels: string[];
    forwarder?: ForwarderState;
    dispatchTokenFile: string;
  }
): Promise<{ pieces: Piece[]; stopped: boolean }> {
  let token: string | undefined;
  const secretMissing = (piece: Piece) =>
    piece.piece === "dispatch-secret" && piece.status === "missing";
  if (pieces.some(secretMissing)) {
    const read = await readDispatchToken(dispatchTokenFile);
    if (!("value" in read))
      return {
        pieces: pieces.map((piece) => (secretMissing(piece) ? read : piece)),
        stopped: true,
      };
    token = read.value;
  }
  const fixed: Piece[] = [];
  for (const piece of pieces) {
    // oxlint-disable eslint/no-await-in-loop -- Writes run in report order.
    if (piece.status !== "missing") fixed.push(piece);
    else if (piece.piece === "request-labels")
      fixed.push(await createLabels(repository, labels, { gh, mint }));
    else if (piece.piece === "dispatch-secret" && token !== undefined)
      fixed.push(await setDispatchSecret(repository, { gh, token }));
    // Without state the assessment found an open onboarding pull request: nothing to write.
    else if (piece.piece === "forwarder-workflow" && forwarder)
      fixed.push(
        await openForwarderPullRequest(repository, forwarder, { gh, mint })
      );
    else fixed.push(piece);
    // oxlint-enable eslint/no-await-in-loop
  }
  return { pieces: fixed, stopped: false };
}
