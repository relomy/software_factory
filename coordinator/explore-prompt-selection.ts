// Which Explore prompt applies to a request issue: the one seam a variant prompt plugs into. A variant is chosen only
// by the `Explore prompt:` entry of the issue's provenance footer; the caller has checked the issue's author.
import { readExplorePromptEntry } from "./provenance-footer.ts";

export interface ExplorePromptSelection {
  prompt: "exploration" | "architecture-review";
  /** Set when the footer asked for a prompt that could not be used; the published report shows it. */
  note?: string;
}

// The only request text a note repeats: a bounded, plain name.
const QUOTABLE = /^[a-z0-9-]{1,64}$/u;

export function selectExplorePrompt(issue: unknown): ExplorePromptSelection {
  const body = (issue as { body?: unknown } | null | undefined)?.body;
  const name = readExplorePromptEntry(
    typeof body === "string" ? body : undefined
  );
  if (name === undefined) return { prompt: "exploration" };
  if (name === "architecture-review") return { prompt: name };
  let problem = "is malformed or repeated";
  if (name !== null)
    problem = QUOTABLE.test(name)
      ? `names \`${name}\`, which is not a known prompt`
      : "does not name a known prompt";
  return {
    prompt: "exploration",
    note: `The request footer's \`Explore prompt:\` entry ${problem}, so this ran as an ordinary Explore.`,
  };
}
