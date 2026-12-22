// The forwarder workflow piece of the onboarding command, private to `scripts/onboard.ts`. The canonical template is
// `factory-dispatch.yml` beside this file; a Source repository's forwarder is present only when it is that file,
// byte for byte. Identities follow #672: the operator's gh reads, makes the branch and commits the forwarder to it, so
// the operator is author and committer; the App installation token only opens the pull request. The App has no
// Workflows permission, so no App write touches `.github/workflows/`.
import { readFile } from "node:fs/promises";
import type { Gh, Mint, Piece } from "../onboard.ts";

export const FORWARDER_PATH = ".github/workflows/factory-dispatch.yml";
const BRANCH = "factory/onboard-forwarder";

export const template = () =>
  readFile(new URL("factory-dispatch.yml", import.meta.url), "utf8");

/** What the fix needs from the assessment: the commit it read and the forwarder's blob there, if any. */
export interface ForwarderState {
  commit: string;
  blob?: string;
}

// The forwarder at a ref, or undefined when GitHub reports it absent.
async function forwarderAt(repository: string, ref: string, gh: Gh) {
  let reply: string;
  try {
    reply = await gh([
      "api",
      `repos/${repository}/contents/${FORWARDER_PATH}?ref=${encodeURIComponent(ref)}`,
    ]);
  } catch (error) {
    if ((error as { status?: unknown }).status === 404) return undefined;
    throw error;
  }
  const { sha, content } = JSON.parse(reply) as {
    sha: string;
    content: string;
  };
  return { sha, text: Buffer.from(content, "base64").toString("utf8") };
}

async function openPull(repository: string, gh: Gh) {
  const [owner] = repository.split("/");
  const pulls = JSON.parse(
    await gh([
      "api",
      `repos/${repository}/pulls?state=open&head=${owner}:${encodeURIComponent(BRANCH)}`,
    ]),
  ) as { number: number; html_url: string }[];
  return pulls[0];
}

function missing(detail: string, hint: string): Piece {
  return { piece: "forwarder-workflow", status: "missing", detail, hint };
}

export async function assessForwarder(
  repository: string,
  commit: string,
  gh: Gh,
): Promise<{ piece: Piece; exists: boolean; state?: ForwarderState }> {
  const current = await forwarderAt(repository, commit, gh);
  const exists = current !== undefined;
  if (current?.text === (await template()))
    return {
      piece: {
        piece: "forwarder-workflow",
        status: "present",
        detail: `${FORWARDER_PATH} matches the template`,
      },
      exists,
    };
  const pull = await openPull(repository, gh);
  if (pull)
    return {
      exists,
      piece: missing(
        `${FORWARDER_PATH} is not on the default branch; onboarding pull request #${pull.number} is open`,
        `Review and merge ${pull.html_url}`,
      ),
    };
  return {
    exists,
    piece: missing(
      current
        ? `${FORWARDER_PATH} differs from the template`
        : `${FORWARDER_PATH} does not exist`,
      `Run npm run onboard -- ${repository} to open a pull request that ${current ? "replaces" : "adds"} it`,
    ),
    state: { commit, ...(current ? { blob: current.sha } : {}) },
  };
}

function blocked(detail: string, hint: string): Piece {
  return { piece: "forwarder-workflow", status: "blocked", detail, hint };
}

const post = (
  gh: Gh,
  path: string,
  body: unknown,
  env?: Record<string, string>,
) =>
  gh(["api", "--method", "POST", path, "--input", "-"], {
    input: JSON.stringify(body),
    ...(env ? { env } : {}),
  });

async function branchTip(repository: string, gh: Gh) {
  const { object } = JSON.parse(
    await gh(["api", `repos/${repository}/git/ref/heads/${BRANCH}`]),
  ) as { object: { sha: string } };
  return object.sha;
}

// Whether the tip's history holds the commit: compare reports the commits the commit has that the tip lacks.
async function containsCommit(
  repository: string,
  commit: string,
  tip: string,
  gh: Gh,
) {
  const { behind_by } = JSON.parse(
    await gh(["api", `repos/${repository}/compare/${commit}...${tip}`]),
  ) as { behind_by: number };
  return behind_by === 0;
}

// A commit on both histories: the tip's and the assessed commit's. Its tree is the assessed commit's with the template
// at the forwarder path, so the pull request's diff is the forwarder change alone. The ref moves forward, never forced.
async function catchUp(
  repository: string,
  state: ForwarderState,
  tip: string,
  text: string,
  gh: Gh,
  message: string,
) {
  const { tree: base } = JSON.parse(
    await gh(["api", `repos/${repository}/git/commits/${state.commit}`]),
  ) as { tree: { sha: string } };
  const { sha: tree } = JSON.parse(
    await post(gh, `repos/${repository}/git/trees`, {
      base_tree: base.sha,
      tree: [
        {
          path: FORWARDER_PATH,
          mode: "100644",
          type: "blob",
          content: text,
        },
      ],
    }),
  ) as { sha: string };
  const { sha: commit } = JSON.parse(
    await post(gh, `repos/${repository}/git/commits`, {
      message,
      tree,
      parents: [tip, state.commit],
    }),
  ) as { sha: string };
  await gh(
    [
      "api",
      "--method",
      "PATCH",
      `repos/${repository}/git/refs/heads/${BRANCH}`,
      "--input",
      "-",
    ],
    { input: JSON.stringify({ sha: commit, force: false }) },
  );
}

// The onboarding branch holds the template after this: made from the assessed commit, or, when an earlier run left
// it, given the template by a commit. Where the earlier run's history lacks the assessed commit, that commit becomes a
// parent of the new one (catchUp); otherwise the template is committed to the branch as it is. No author or committer
// is sent, so GitHub records the operator.
async function pushBranch(
  repository: string,
  state: ForwarderState,
  gh: Gh,
  message: string,
) {
  const text = await template();
  let blob = state.blob;
  try {
    await post(gh, `repos/${repository}/git/refs`, {
      ref: `refs/heads/${BRANCH}`,
      sha: state.commit,
    });
  } catch (error) {
    if ((error as { status?: unknown }).status !== 422) throw error;
    const tip = await branchTip(repository, gh);
    if (!(await containsCommit(repository, state.commit, tip, gh)))
      return catchUp(repository, state, tip, text, gh, message);
    const onBranch = await forwarderAt(repository, BRANCH, gh);
    if (onBranch?.text === text) return;
    blob = onBranch?.sha;
  }
  await gh(
    [
      "api",
      "--method",
      "PUT",
      `repos/${repository}/contents/${FORWARDER_PATH}`,
      "--input",
      "-",
    ],
    {
      input: JSON.stringify({
        message,
        content: Buffer.from(text).toString("base64"),
        branch: BRANCH,
        ...(blob ? { sha: blob } : {}),
      }),
    },
  );
}

const PULL_BODY = `Adds \`${FORWARDER_PATH}\`, the forwarder from relomy/software_factory's canonical template (\`scripts/onboard/factory-dispatch.yml\`), opened by \`npm run onboard\`. Once merged, an owner's \`agent:*\` request label here requests a factory operation.`;

const ADD_TITLE = "ci: add the factory dispatch forwarder";
const REPLACE_TITLE =
  "ci: update the factory dispatch forwarder to the current template";
const REPLACE_BODY = `Replaces the existing \`${FORWARDER_PATH}\` with relomy/software_factory's current template (\`scripts/onboard/factory-dispatch.yml\`), opened by \`npm run onboard\`. The same run re-sets this repository's \`FACTORY_DISPATCH_TOKEN\` (relomy/software_factory#935), so merge promptly.`;

export async function openForwarderPullRequest(
  repository: string,
  state: ForwarderState,
  { gh, mint }: { gh: Gh; mint: Mint },
): Promise<Piece> {
  const replacing = state.blob !== undefined;
  const title = replacing ? REPLACE_TITLE : ADD_TITLE;
  try {
    await pushBranch(repository, state, gh, title);
  } catch (error) {
    // gh's errors name the call and GitHub's answer, never a credential.
    return blocked(
      `committing to ${BRANCH}: ${(error as Error).message}`,
      `Check the operator's gh may push to ${repository} and has the workflow scope (gh auth refresh -s workflow), then run this command again`,
    );
  }
  let pull: { html_url: string };
  try {
    const { default_branch: base } = JSON.parse(
      await gh(["api", `repos/${repository}`]),
    ) as { default_branch: string };
    // Without contents read, GitHub refuses a private repository's pull request: "not all refs are readable".
    const token = await mint({ contents: "read", pull_requests: "write" });
    pull = JSON.parse(
      await post(
        gh,
        `repos/${repository}/pulls`,
        {
          title,
          head: BRANCH,
          base,
          body: replacing ? REPLACE_BODY : PULL_BODY,
        },
        { GH_TOKEN: token },
      ),
    ) as { html_url: string };
  } catch (error) {
    return blocked(
      `pushed ${BRANCH}; opening the pull request: ${(error as Error).message}`,
      "Fix the cause, then run the command again; it reuses the branch",
    );
  }
  return {
    piece: "forwarder-workflow",
    status: "fixed",
    detail: `opened ${pull.html_url}`,
    hint: `Review and merge ${pull.html_url}`,
  };
}
