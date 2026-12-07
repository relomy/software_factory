// Which Explore prompt applies to a request issue. The one seam a variant prompt plugs into: it always returns the
// ordinary prompt today, and reads nothing from the issue, so text resembling a footer entry in a body changes nothing.
export type ExplorePromptName = "exploration";

export function selectExplorePrompt(_issue: unknown): ExplorePromptName {
  return "exploration";
}
