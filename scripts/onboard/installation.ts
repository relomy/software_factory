// The App installation piece of the onboarding command, private to `scripts/onboard.ts`. The App settings are the
// Software Factory repository variables the factory workflow uses, read with the operator's gh; the lookup is the
// writer's App token minting (`coordinator/writer-session.ts`).
import type { KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  APP_NOT_INSTALLED,
  mintInstallationToken,
  parseAppKey,
} from "../../coordinator/writer-session.ts";
import type { Fetch, Gh, Mint, Piece } from "../onboard.ts";
import type { AppActor } from "./policy.ts";

/** The factory's own repository, whose Actions variables hold the App settings. */
export const FACTORY_REPOSITORY = "relomy/software_factory";

const SETTINGS_HINT = `Check the App settings FACTORY_APP_CLIENT_ID, FACTORY_APP_SLUG and FACTORY_APP_KEY_FILE in ${FACTORY_REPOSITORY}'s Actions variables`;

interface AppSettings {
  slug: string;
  clientId: string;
  keyFile: string;
  key: KeyObject;
}

function blocked(detail: string): Piece {
  return {
    piece: "app-installation",
    status: "blocked",
    detail,
    hint: SETTINGS_HINT,
  };
}

// The App settings and key, or why the App can be used on no repository at all.
export async function appSettings(gh: Gh): Promise<AppSettings | Piece> {
  let variables: { name: string; value: string }[];
  try {
    variables = JSON.parse(
      await gh([
        "variable",
        "list",
        "--repo",
        FACTORY_REPOSITORY,
        "--json",
        "name,value",
      ]),
    ) as typeof variables;
  } catch (error) {
    // gh's errors name the call and GitHub's answer, never a credential.
    return blocked(`reading the App settings: ${(error as Error).message}`);
  }
  const variable = (name: string) =>
    variables.find((entry) => entry.name === name)?.value ?? "";
  const slug = variable("FACTORY_APP_SLUG");
  const clientId = variable("FACTORY_APP_CLIENT_ID");
  const keyFile = variable("FACTORY_APP_KEY_FILE");
  if (!slug || !clientId || !keyFile)
    return blocked(`the App settings are not all set in ${FACTORY_REPOSITORY}`);
  try {
    return {
      slug,
      clientId,
      keyFile,
      key: parseAppKey(await readFile(keyFile, "utf8")),
    };
  } catch (error) {
    // A missing file's error names its path; the key parser's names no key material.
    return blocked(`reading the App key: ${(error as Error).message}`);
  }
}

export async function appInstallation(
  repository: string,
  { gh, fetch }: { gh: Gh; fetch: Fetch },
): Promise<{ piece: Piece; mint?: Mint; app?: AppActor }> {
  const settings = await appSettings(gh);
  if ("piece" in settings) return { piece: settings };
  const { slug, clientId, keyFile, key } = settings;
  // The App as an Actions policy's actors name it, from the latest mint.
  let app: AppActor | undefined;
  const mint: Mint = async (permissions) => {
    const minted = await mintInstallationToken({
      key,
      settings: { keyFile, clientId, slug, permissions },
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
  mint: Mint,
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
    return blocked(detail);
  }
  return {
    piece: "app-installation",
    status: "present",
    detail: `${slug} is installed on ${repository}`,
  };
}
