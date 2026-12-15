// Resolved-model observation: reads the attributable native session to report which model actually ran.
import { readFile } from "node:fs/promises";

// The fields of a native session record that can name the model.
interface SessionRecord {
  type?: string;
  message?: { model?: unknown };
  payload?: { model?: unknown };
}

// Only native turn-context records in the attributable session describe execution identity.
// A cumulative session can contain several models; never choose one from ambiguous history.
export async function observeResolvedModel(
  modelSelection: { provider: string },
  turn: { iterations?: Array<{ sessionId?: string }> },
  promptEvidence: { form?: string; sessionPath?: string; sessionId?: string },
) {
  const unknown = { status: "unknown", model: null, provenance: null };
  try {
    const sessions = new Set(
      turn.iterations?.map((item) => item.sessionId).filter(Boolean),
    );
    if (sessions.size !== 1 || promptEvidence.form !== "native-session")
      return unknown;
    const records: SessionRecord[] = (
      await readFile(promptEvidence.sessionPath!, "utf8")
    )
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    const models = records
      .filter((item) =>
        modelSelection.provider === "claude"
          ? item.type === "assistant"
          : item.type === "turn_context",
      )
      .map((item) =>
        modelSelection.provider === "claude"
          ? item.message?.model
          : item.payload?.model,
      );
    if (
      !models.length ||
      models.some(
        (model) =>
          typeof model !== "string" || !model.trim() || /[\r\n\0]/u.test(model),
      ) ||
      new Set(models).size !== 1
    )
      return unknown;
    return {
      status: "known",
      model: models[0],
      provenance: {
        source:
          modelSelection.provider === "claude"
            ? "claude-native-assistant"
            : "codex-native-turn-context",
        sessionId: promptEvidence.sessionId,
        sessionPath: promptEvidence.sessionPath,
      },
    };
  } catch {
    return unknown;
  }
}

// A model observation as the report shows it: the session's host path stays in the saved record, not in the comment.
export function withoutHostPaths(observation: unknown) {
  const { provenance, ...rest } = observation as {
    provenance?: Record<string, unknown> | null;
  };
  if (!provenance || typeof provenance !== "object") return observation;
  const { sessionPath: _sessionPath, ...kept } = provenance;
  return { ...rest, provenance: kept };
}
