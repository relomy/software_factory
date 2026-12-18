import { codexActionNames } from "./codex-actions.ts";
import type { ObservationFacts } from "./observation.ts";

const detailKinds = new Set(["setup", "check", "turn", "action"]);
export const ordinal = (value: number | undefined) =>
  Number.isInteger(value) && value! >= 1 && value! <= 10000;

// Closed allowlist of detail metadata; null means the facts are not a reviewed detail span.
export function detailMetadata(
  facts: ObservationFacts,
): Record<string, unknown> | null {
  if (!detailKinds.has(facts.kind!) || !ordinal(facts.sequence)) return null;
  const metadata: Record<string, unknown> = { sequence: facts.sequence };
  if (facts.kind === "action") {
    if (![1, 2].includes(facts.turn as number)) return null;
    metadata.turn = facts.turn;
    metadata.action = codexActionNames.includes(facts.action!)
      ? facts.action
      : "unknown";
    metadata.timing =
      facts.timing === "call-to-result" ? facts.timing : "unknown";
  } else if (facts.kind === "turn") {
    metadata.action_coverage = ["available", "partial"].includes(
      facts.coverage!,
    )
      ? facts.coverage
      : "unknown";
  } else {
    if (!["head", "baseline", "model"].includes(facts.scope!)) return null;
    metadata.scope = facts.scope;
  }
  if (
    Number.isInteger(facts.exitCode) &&
    facts.exitCode! >= 0 &&
    facts.exitCode! <= 255
  )
    metadata.exit_code = facts.exitCode;
  return metadata;
}
