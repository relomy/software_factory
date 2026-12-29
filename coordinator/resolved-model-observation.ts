// Resolved-model observation: reads the attributable native session to report which model actually ran.
import { readFile } from "node:fs/promises";
import { isRecord } from "./json-record.ts";

// The fields of a native session record that can name the model.
interface SessionRecord {
  type?: string;
  message?: { model?: unknown } | null;
  payload?: { model?: unknown } | null;
}

// A session line that is not a JSON object makes the whole session unattributable.
function parseSessionRecord(line: string): SessionRecord {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) throw new Error("A session line is not an object");
  const { type, message, payload } = parsed;
  return {
    type: typeof type === "string" ? type : undefined,
    message: isRecord(message) ? message : undefined,
    payload: isRecord(payload) ? payload : undefined,
  };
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
      .map(parseSessionRecord);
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
