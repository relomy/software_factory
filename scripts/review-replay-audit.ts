// The review's audit as scored text for the replay (docs/coordinator/review-replay.md). The rows are read through the
// coordinator's `ReviewAudit` type, so renaming a scored field there fails the typecheck here.
import type { ReviewAudit } from "../coordinator/review-audit.ts";

type AuditTable = "couldNotRun" | "defects" | "risks";

// What each scored table says, per row. `commandsRun`, `red` and `claims` restate the input (the commands the run
// made, the pull request's own claims) and are not scored.
const ROW_TEXT: {
  [Table in AuditTable]: (row: ReviewAudit[Table][number]) => string[];
} = {
  couldNotRun: ({ command, error }) => [command, error],
  defects: ({ defect, detail }) => [defect, detail],
  risks: ({ risk, outcome }) => [risk, outcome],
};

export interface AuditItem {
  source: `audit.${AuditTable}`;
  /** Starts with the table, so a matched text says where it came from. */
  text: string;
}

const isRow = (row: unknown): row is Record<string, unknown> =>
  typeof row === "object" && row !== null;

/** The scored text of a submitted audit: one item per non-empty row of each scored table. The audit is model output
 * the coordinator accepted, but a result saved before the audit existed has none, so anything absent is skipped. */
export function auditItems(audit: unknown): AuditItem[] {
  if (!isRow(audit)) return [];
  return (Object.keys(ROW_TEXT) as AuditTable[]).flatMap((table) => {
    const rows: unknown = audit[table];
    const textOf = ROW_TEXT[table] as (row: unknown) => string[];
    return (Array.isArray(rows) ? rows : []).filter(isRow).flatMap((row) => {
      const text = textOf(row)
        .filter((part) => typeof part === "string" && part.trim() !== "")
        .join(": ");
      return text
        ? [
            {
              source: `audit.${table}` as const,
              text: `audit.${table}: ${text}`,
            },
          ]
        : [];
    });
  });
}
