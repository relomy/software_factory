// Which Explore prompt applies to a request issue: the one seam a variant prompt plugs into. A variant is chosen only
// by the issue's provenance footer carrying both a `Filed by factory_ops job` entry and an `Explore prompt:` entry; the caller has checked the issue's author.
import {
  hasFiledByEntry,
  readExplorePromptEntry,
} from "./provenance-footer.ts";

export interface ExplorePromptSelection {
  prompt: "exploration" | "architecture-review";
  /** Set when the footer asked for a prompt that could not be used; the published report shows it. */
  note?: string;
}

// The only request text a note repeats: a bounded, plain name.
const QUOTABLE = /^[a-z0-9-]{1,64}$/u;

export function selectExplorePrompt(issue: unknown): ExplorePromptSelection {
  const rawBody = (issue as { body?: unknown } | null | undefined)?.body;
  const body = typeof rawBody === "string" ? rawBody : undefined;
  const name = readExplorePromptEntry(body);
  if (name === undefined) return { prompt: "exploration" };
  // Without the Filed by entry the name is treated as unknown, as a hand-typed entry is not a factory_ops review.
  if (name === "architecture-review" && hasFiledByEntry(body))
    return { prompt: name };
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
