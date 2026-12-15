// The model-selection section of a run comment: the requested model and what each phase observed, without the host
// path of a session. Private to `coordinator/run-comment.ts`.

import { withoutSessionPath } from "./host-paths.ts";

/** What a run asked for and what its phases observed. */
export interface ModelSelection {
  selection: { provider: string; model: string } | null | undefined;
  source?: string | undefined;
  observations: unknown[];
}

/** The section's body lines; none when the run recorded no selection. */
export function modelSelectionLines({
  selection,
  source,
  observations,
}: ModelSelection) {
  if (!selection) return [];
  return [
    `Requested model: ${selection.provider} / ${selection.model}${source ? ` (${source})` : ""}`,
    `Resolved model observations: ${JSON.stringify(observations.length ? observations.map(withoutSessionPath) : "unknown")}`,
  ];
}
