// What the two block comparisons share: statements lined up by their tokens, the
// findings they report, and the merge of those findings into a move comparison.
import { editScript } from "./test-inventory-edit-script.ts";
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { MoveComparison } from "./test-inventory-move.ts";
import type { Statement } from "./test-inventory-source.ts";

/** What a block comparison found: its findings, and the code it accounted for. */
export type Comparison = {
  findings: Finding[];
  inside: Set<Token>;
  /** The head functions that hold the blocks, once the extraction is found. */
  homes?: Statement[];
};

/** The merged result, and the failing findings that stay failing under a strip. */
export type Settled = { result: MoveComparison; gated: Set<Finding> };

// The statements each side lost or gained between two equal ones; `at` counts
// the base statements before the group.
export type Group = { removed: number[]; added: number[]; at: number };
export type Alignment = { groups: Group[]; equal: number[] };

export const SEPARATOR = "\u0001";
export const keyOf = (keys: string[]) => keys.join(SEPARATOR);
export const plain = (statement: Statement) =>
  keyOf(statement.tokens.map((token) => token.key));
export const tolerated = (label: string, added: Token[]): Finding => ({
  label,
  fails: false,
  removed: [],
  added,
});
export const failing = (
  label: string,
  removed: Token[],
  added: Token[],
): Finding => ({
  label,
  fails: true,
  removed,
  added,
});

export function align(base: string[], head: string[]): Alignment | undefined {
  const ops = editScript(base, head);
  if (!ops) return undefined;
  const groups: Group[] = [];
  const equal: number[] = [];
  let open: Group | undefined;
  let at = 0;
  for (const op of ops) {
    if (op.kind === "equal") {
      equal.push(op.head);
      open = undefined;
      at += 1;
      continue;
    }
    if (!open) {
      open = { removed: [], added: [], at };
      groups.push(open);
    }
    if (op.kind === "delete") {
      open.removed.push(op.base);
      at += 1;
    } else open.added.push(op.head);
  }
  return { groups, equal };
}

/**
 * A group as one failing finding. Statements changed in place, as many gained
 * as lost, are narrowed to the tokens that differ, so a dropped call inside an
 * `if` names its own lines.
 */
export function difference(
  group: Group,
  base: Token[][],
  head: Token[][],
): Finding {
  const removed = group.removed.map((i) => base[i] ?? []);
  const added = group.added.map((i) => head[i] ?? []);
  const label =
    removed.length === 0 ? "added" : added.length === 0 ? "removed" : "changed";
  if (removed.length > 0 && removed.length === added.length) {
    const narrowed = removed.map((tokens, i) =>
      narrow(tokens, added[i] as Token[]),
    );
    if (narrowed.every(Boolean)) {
      return failing(
        label,
        narrowed.flatMap((n) => n?.removed ?? []),
        narrowed.flatMap((n) => n?.added ?? []),
      );
    }
  }
  return failing(label, removed.flat(), added.flat());
}

function narrow(base: Token[], head: Token[]) {
  const ops = editScript(
    base.map((t) => t.key),
    head.map((t) => t.key),
  );
  if (!ops) return undefined;
  return {
    removed: ops.flatMap((op) =>
      op.kind === "delete" ? [base[op.base] as Token] : [],
    ),
    added: ops.flatMap((op) =>
      op.kind === "insert" ? [head[op.head] as Token] : [],
    ),
  };
}

const lines = (tokens: Token[]) =>
  [...new Set(tokens.map((t) => `${t.file}:${t.line}`))].join(",");

/**
 * Replaces the token findings that fall inside the code a block comparison
 * covered with its findings, so no line is counted twice; imports are untouched.
 */
export function settle(
  compared: MoveComparison,
  comparison: Comparison,
): Settled {
  const imports = new Set(compared.importFindings ?? []);
  const covered = (finding: Finding) => {
    const tokens = [...finding.removed, ...finding.added];
    return (
      finding.fails &&
      tokens.length > 0 &&
      tokens.every((token) => comparison.inside.has(token))
    );
  };
  const seen = new Set<string>();
  const findings = [
    ...compared.findings.filter(
      (finding) => imports.has(finding) || !covered(finding),
    ),
    ...comparison.findings,
  ].filter((finding) => {
    if (!finding.fails || imports.has(finding)) return true;
    const signature = `${finding.label}|${lines(finding.removed)}|${lines(finding.added)}`;
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
  return {
    result: { ...compared, findings },
    gated: new Set(
      findings.filter((finding) => finding.fails && !imports.has(finding)),
    ),
  };
}
