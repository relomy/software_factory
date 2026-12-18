// Fix mode of the onboarding command, private to `scripts/onboard.ts`: it turns each missing piece of the assessment
// into a write, and reports the piece as fixed, or blocked with the reason. Identities follow #672: the App
// installation token ensures labels (create, or update colour and description; never rename or delete); the operator's gh sets the secret; the
// forwarder is committed by the operator and its pull request opened by the App (`./forwarder.ts`); the operator's gh also creates the Actions policy, only when a public repository has none for the forwarder.
import type { Gh, Mint, Piece } from "../onboard.ts";
import {
  DISPATCH_SECRET,
  readDispatchToken,
  setDispatchSecret,
} from "./dispatch-token.ts";
import type { LabelChange } from "./labels.ts";
import { openForwarderPullRequest, type ForwarderState } from "./forwarder.ts";
import { createArgs, type PolicyBody } from "./policy.ts";

// Creates the Actions policy through the operator's gh, never the App (which never gets Administration). Only a
// create: an existing policy is never changed.
async function createPolicy(
  repository: string,
  body: PolicyBody,
  gh: Gh,
): Promise<Piece> {
  try {
    await gh(createArgs(repository), { input: JSON.stringify(body) });
  } catch (error) {
    return {
      piece: "actions-policy",
      status: "blocked",
      detail: `creating the Actions policy ${body.name}: ${(error as Error).message}`,
      hint: `Check the operator's gh may write ${repository}'s Actions policies (gh auth status), then run this command again`,
    };
  }
  return {
    piece: "actions-policy",
    status: "fixed",
    detail: `created the Actions policy ${body.name}, allowing ${body.rules[0]?.parameters.allowed_events.join(" and ")} for ${body.conditions.workflow_path.include.join(", ")}`,
  };
}

async function ensureLabels(
  repository: string,
  changes: LabelChange[],
  { gh, mint }: { gh: Gh; mint: Mint },
): Promise<Piece> {
  const done: string[] = [];
  let label = "the installation token";
  try {
    const token = await mint({ issues: "write" });
    for (const change of changes) {
      label = change.name;
      // oxlint-disable-next-line eslint/no-await-in-loop -- One label at a time, so a failure names what was done.
      await gh(
        [
          "label",
          change.action === "create" ? "create" : "edit",
          change.name,
          "--repo",
          repository,
          "--color",
          change.color,
          "--description",
          change.description,
        ],
        { env: { GH_TOKEN: token } },
      );
      done.push(
        `${change.action === "create" ? "created" : "updated"} ${label}`,
      );
    }
  } catch (error) {
    // gh's and the minting module's errors name the call and GitHub's answer; the token is only in gh's env.
    return {
      piece: "request-labels",
      status: "blocked",
      detail: `${done.join(", ") || "nothing written"}; ${label}: ${(error as Error).message}`,
      hint: "Fix the cause, then run the command again; it writes only the labels still missing or drifted",
    };
  }
  return {
    piece: "request-labels",
    status: "fixed",
    detail: done.join(", "),
  };
}

// Each missing piece written, in report order. A missing secret needs the shared dispatch token file, read before
// any write: missing, unsafe or empty, it blocks the secret with how to fix it, and the fix stops with nothing
// written, so the operator fixes the first problem first. A forwarder that differs from the template (state with a
// blob) is replaced by a pull request, and the template dispatches to a receiver the old secret cannot reach, so the
// secret is re-set on this repository too: after the pull request, and only if that came back fixed, so a failed push
// never leaves the new token without the replacement forwarder. The write cannot wait for the merge (fix mode is
// stateless), so the old forwarder fails until the operator merges: docs/ci.md, Dispatch token.
export async function fixPieces(
  repository: string,
  pieces: Piece[],
  {
    gh,
    mint,
    labels,
    forwarder,
    policy,
    dispatchTokenFile,
  }: {
    gh: Gh;
    mint: Mint;
    labels: LabelChange[];
    forwarder?: ForwarderState;
    policy?: PolicyBody;
    dispatchTokenFile: string;
  },
): Promise<{ pieces: Piece[]; stopped: boolean }> {
  let token: string | undefined;
  // A forwarder is replaced only with state that has a blob, and state exists only while its piece is missing.
  const replacing = forwarder?.blob !== undefined;
  const secretWanted = (piece: Piece) =>
    piece.piece === "dispatch-secret" &&
    (piece.status === "missing" || (replacing && piece.status === "present"));
  if (pieces.some(secretWanted)) {
    const read = await readDispatchToken(dispatchTokenFile);
    if (!("value" in read))
      return {
        pieces: pieces.map((piece) => (secretWanted(piece) ? read : piece)),
        stopped: true,
      };
    token = read.value;
  }
  const fixed: Piece[] = [];
  for (const piece of pieces) {
    // oxlint-disable eslint/no-await-in-loop -- Writes run in report order.
    if (replacing && secretWanted(piece)) fixed.push(piece);
    else if (piece.status !== "missing") fixed.push(piece);
    else if (piece.piece === "request-labels")
      fixed.push(await ensureLabels(repository, labels, { gh, mint }));
    else if (piece.piece === "dispatch-secret" && token !== undefined)
      fixed.push(await setDispatchSecret(repository, { gh, token }));
    // Without state the assessment found an open onboarding pull request: nothing to write.
    else if (piece.piece === "forwarder-workflow" && forwarder)
      fixed.push(
        await openForwarderPullRequest(repository, forwarder, { gh, mint }),
      );
    else if (piece.piece === "actions-policy" && policy)
      fixed.push(await createPolicy(repository, policy, gh));
    else fixed.push(piece);
    // oxlint-enable eslint/no-await-in-loop
  }
  const secret = fixed.findIndex(({ piece }) => piece === "dispatch-secret");
  const pull = fixed.find(({ piece }) => piece === "forwarder-workflow");
  // The secret was left for last: set only after the replacement pull request is open.
  if (
    replacing &&
    token !== undefined &&
    secret >= 0 &&
    pull?.status === "fixed"
  ) {
    const reset = await setDispatchSecret(repository, { gh, token });
    fixed[secret] =
      reset.status === "fixed" && fixed[secret]?.status === "present"
        ? {
            ...reset,
            detail: `${DISPATCH_SECRET} re-set from the shared dispatch token file because the forwarder is being replaced`,
          }
        : reset;
  }
  return { pieces: fixed, stopped: false };
}
