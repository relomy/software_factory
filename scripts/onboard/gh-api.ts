// A GitHub REST read through the operator's gh, for the onboarding command's modules: private to
// `scripts/onboard.ts` and its folder.
import type { Gh } from "../onboard.ts";

/** `gh api <path> <flags>`, parsed as JSON. */
export async function api<T>(gh: Gh, path: string, ...flags: string[]) {
  return JSON.parse(await gh(["api", path, ...flags])) as T;
}
