// The model-selection section of a run comment: the requested model and what each phase observed, without the host
// path of a session. Private to `coordinator/run-comment.ts`.

import { withoutSessionPath } from "./host-paths.ts";

/** What a run asked for and what its phases observed. */
export interface ModelSelection {
  selection: { provider: string; model: string } | null | undefined;
  source?: string | undefined;
  observations: unknown[];
}

// One observation as text: `claude-opus (claude-native-assistant)`, or its status when no model was named.
function observationText(observation: unknown) {
  const { status, model, provenance } = withoutSessionPath(observation) as {
    status?: unknown;
    model?: unknown;
    provenance?: { source?: unknown; sessionId?: unknown } | null;
  };
  const where = [
    typeof provenance?.source === "string" ? provenance.source : undefined,
    typeof provenance?.sessionId === "string"
      ? `session ${provenance.sessionId}`
      : undefined,
  ].filter(Boolean);
  const source = where.length ? ` (${where.join(", ")})` : "";
  const name =
    typeof model === "string" && model
      ? model
      : typeof status === "string"
        ? status
        : "unknown";
  return `${name}${source}`;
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
    `Resolved model observations: ${observations.length ? observations.map(observationText).join(", ") : "unknown"}`,
  ];
}
