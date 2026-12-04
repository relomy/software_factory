// The App installation piece of the onboarding command, private to `scripts/onboard.ts`. The App settings are the
// Software Factory repository variables the factory workflow uses, read with the operator's gh; the lookup is the
// writer's App token minting (`coordinator/writer-access.mjs`).
import { readFile } from "node:fs/promises";
import {
  APP_NOT_INSTALLED,
  mintInstallationToken,
  parseAppKey,
} from "../../coordinator/writer-access.mjs";
import type { Fetch, Gh, Mint, Piece } from "../onboard.ts";
import type { AppActor } from "./policy.ts";

/** The factory's own repository, whose Actions variables hold the App settings. */
export const FACTORY_REPOSITORY = "relomy/software_factory";

export async function appInstallation(
  repository: string,
  { gh, fetch }: { gh: Gh; fetch: Fetch }
): Promise<{ piece: Piece; mint: Mint; app?: AppActor }> {
  const variables = JSON.parse(
    await gh([
      "variable",
      "list",
      "--repo",
      FACTORY_REPOSITORY,
      "--json",
      "name,value",
    ])
  ) as { name: string; value: string }[];
  const variable = (name: string) =>
    variables.find((entry) => entry.name === name)?.value ?? "";
  const slug = variable("FACTORY_APP_SLUG");
  const keyFile = variable("FACTORY_APP_KEY_FILE");
  // The App as an Actions policy's actors name it, from the latest mint.
  let app: AppActor | undefined;
  const mint: Mint = async (permissions) => {
    const minted = await mintInstallationToken({
      key: parseAppKey(await readFile(keyFile, "utf8")),
      settings: {
        keyFile,
        clientId: variable("FACTORY_APP_CLIENT_ID"),
        slug,
        permissions,
      },
      repository,
      fetch,
    });
    const { installationId, appId } = minted;
    app = { slug, installationId, ...(appId ? { appId } : {}) };
    return minted.token;
  };
  const piece = await installationPiece(repository, slug, mint);
  return { piece, mint, ...(app ? { app } : {}) };
}

async function installationPiece(
  repository: string,
  slug: string,
  mint: Mint
): Promise<Piece> {
  try {
    // The narrowest permission: the token is never used, only the lookup it requires.
    await mint({ metadata: "read" });
  } catch (error) {
    // The minting module's errors name a stage and a closed reason, never a token or key.
    const detail = (error as Error).message;
    if ((error as { code?: unknown }).code === APP_NOT_INSTALLED)
      return {
        piece: "app-installation",
        status: "missing",
        detail,
        hint: `Install ${slug} on ${repository}: https://github.com/apps/${slug}/installations/new`,
      };
    return {
      piece: "app-installation",
      status: "blocked",
      detail,
      hint: `Check the App settings FACTORY_APP_CLIENT_ID, FACTORY_APP_SLUG and FACTORY_APP_KEY_FILE in ${FACTORY_REPOSITORY}'s Actions variables`,
    };
  }
  return {
    piece: "app-installation",
    status: "present",
    detail: `${slug} is installed on ${repository}`,
  };
}
