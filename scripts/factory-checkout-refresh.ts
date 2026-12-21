// `node scripts/factory-checkout-refresh.ts <checkout> --writer-app-key-file <path> --writer-app-client-id <id>
// --writer-app-slug <slug>`: the factory user's own checkout of relomy/software_factory, fast-forwarded to GitHub's
// `main` before `scripts/factory-as-user.sh` runs a command from it. The factory user has no `gh` login (ADR 0016), so
// the fetch uses an App installation token minted for software_factory with Contents read only (`openRefreshSession`),
// through the forwarded receiver's source checkout preparation (`scripts/forwarded-request.ts`). A checkout with local changes, off `main`,
// with another origin or whose `main` cannot be fast-forwarded is refused with its working tree and local `main` as they
// were (a fetch may still have moved `refs/remotes/origin/main`). After the fast-forward only a check that local `main`
// equals `origin/main` remains, which a successful fast-forward guarantees. The refresh does not check the new
// `.factory.json`, because the running code predates the fast-forward and would judge the new config
// with the old validator. software_factory's config is still validated when it is a forwarded target. Exit code 0 when
// refreshed, 1 when refused, 2 for a usage error. The token is never printed.
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { openRefreshSession } from "../coordinator/cli.ts";
import { createGhRunner } from "../coordinator/gh.ts";
import { hostGit } from "../coordinator/host-git.ts";
import { prepareSourceCheckout } from "./forwarded-request.ts";

export const FACTORY_REPOSITORY = "relomy/software_factory";

const USAGE =
  "Usage: node scripts/factory-checkout-refresh.ts <checkout> --writer-app-key-file <path> --writer-app-client-id <id> --writer-app-slug <slug>\n";
const WRITER_FLAGS = [
  "--writer-app-key-file",
  "--writer-app-client-id",
  "--writer-app-slug",
];

async function refresh(
  checkout: string,
  writerArgs: string[],
  {
    git,
    openSession,
    prepare,
  }: {
    git: typeof hostGit;
    openSession: typeof openRefreshSession;
    prepare: typeof prepareSourceCheckout;
  },
) {
  // The token is minted for the checkout's origin, so check it names software_factory before any mint.
  if (
    git(checkout, "remote", "get-url", "origin") !==
    `https://github.com/${FACTORY_REPOSITORY}.git`
  )
    throw new Error(
      `its origin must be https://github.com/${FACTORY_REPOSITORY}.git`,
    );
  // The refresh's own session: the App token's only permission is `contents: read` (plus the implied metadata read),
  // enough to fetch.
  const { gitAccess: access, app } = await openSession(
    ["--repo", checkout, ...writerArgs],
    { gh: createGhRunner() },
  );
  if (!access || app?.repository !== FACTORY_REPOSITORY)
    throw new Error(`the App token was not minted for ${FACTORY_REPOSITORY}`);
  await prepare(FACTORY_REPOSITORY, checkout, access, {
    validateConfig: false,
  });
}

export async function runFactoryCheckoutRefresh(
  args: string[],
  {
    git = hostGit,
    openSession = openRefreshSession,
    prepare = prepareSourceCheckout,
    writeError,
  }: {
    git?: typeof hostGit;
    openSession?: typeof openRefreshSession;
    prepare?: typeof prepareSourceCheckout;
    writeError: (text: string) => void;
  },
) {
  const [checkout, ...writerArgs] = args;
  if (
    !checkout ||
    !isAbsolute(checkout) ||
    writerArgs.length !== WRITER_FLAGS.length * 2 ||
    WRITER_FLAGS.some((flag) => !writerArgs.includes(flag))
  ) {
    writeError(USAGE);
    return 2;
  }
  try {
    await refresh(checkout, writerArgs, { git, openSession, prepare });
  } catch (error) {
    // The writer session's and the fetch's errors never carry the token; git's merge error names no credential.
    writeError(
      `Refused to refresh the factory user's software_factory checkout at ${checkout}: ${error instanceof Error ? error.message : "refresh failed"}\n`,
    );
    return 1;
  }
  return 0;
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runFactoryCheckoutRefresh(process.argv.slice(2), {
    writeError: (text) => process.stderr.write(text),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write(
        "Refused to refresh the factory user's software_factory checkout\n",
      );
      process.exitCode = 1;
    },
  );
}
