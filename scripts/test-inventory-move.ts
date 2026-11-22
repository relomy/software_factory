// The ordered, two-sided comparison behind the move proof. Both sides are token
// sequences compared in order: a token present on one side only is a difference
// unless it is a tolerated addition (an `export` modifier or an import). Imports
// are compared apart, as whole declarations.
import {
  editScript,
  MAX_EDITS,
  type Op,
} from "./test-inventory-edit-script.ts";
import type { Token } from "./test-inventory-lexer.ts";
import { unquote, type ImportDeclaration } from "./test-inventory-source.ts";

export type Side = { tokens: Token[]; imports: ImportDeclaration[] };

export type Finding = {
  label: string;
  /** A tolerated finding is listed and does not fail the proof. */
  fails: boolean;
  detail?: string;
  removed: Token[];
  added: Token[];
};

export type MoveComparison = {
  findings: Finding[];
  /** Set when the sides differ by more than the aligner will try. */
  unaligned?: string;
};

const USAGE = /\busage:|(?:^|[\s"'`[(])--[a-z][\w-]*/i;
const LITERAL = new Set(["string", "template", "regex"]);

export function compareMove(base: Side, head: Side): MoveComparison {
  const ops = editScript(
    base.tokens.map((token) => token.key),
    head.tokens.map((token) => token.key)
  );
  const importFindings = compareImports(base.imports, head.imports);
  if (!ops) {
    return {
      findings: importFindings,
      unaligned: `the files differ by more than ${MAX_EDITS} tokens; nothing is lined up`,
    };
  }
  return {
    findings: [
      ...classify(hunks(ops, base.tokens, head.tokens)),
      ...importFindings,
    ],
  };
}

type Hunk = { removed: Token[]; added: Token[] };

function hunks(ops: Op[], base: Token[], head: Token[]): Hunk[] {
  const result: Hunk[] = [];
  let open: Hunk | undefined;
  for (const op of ops) {
    if (op.kind === "equal") {
      open = undefined;
      continue;
    }
    if (!open) {
      open = { removed: [], added: [] };
      result.push(open);
    }
    if (op.kind === "delete") open.removed.push(base[op.base] as Token);
    else open.added.push(head[op.head] as Token);
  }
  return result;
}

function classify(all: Hunk[]): Finding[] {
  const findings: Finding[] = [];
  const unmoved: Hunk[] = [];
  for (const hunk of all) {
    const exports = hunk.added.filter((token) => token.role === "export");
    const added = hunk.added.filter((token) => token.role !== "export");
    for (const token of exports) {
      findings.push({
        label: "added export",
        fails: false,
        removed: [],
        added: [token],
      });
    }
    if (hunk.removed.length > 0 || added.length > 0) {
      unmoved.push({ removed: hunk.removed, added });
    }
  }
  const moved = new Set<Hunk>();
  for (const from of unmoved) {
    if (from.added.length > 0 || moved.has(from)) continue;
    const to = unmoved.find(
      (other) =>
        other !== from &&
        !moved.has(other) &&
        other.removed.length === 0 &&
        sameKeys(other.added, from.removed)
    );
    if (!to) continue;
    moved.add(from);
    moved.add(to);
    findings.push({
      label: "moved",
      fails: true,
      removed: from.removed,
      added: to.added,
    });
  }
  // Hunks that trade the same tokens among themselves are a reordering.
  const rest = unmoved.filter((hunk) => !moved.has(hunk));
  const traded =
    rest.length > 1 &&
    sameMultiset(
      rest.flatMap((hunk) => hunk.removed),
      rest.flatMap((hunk) => hunk.added)
    );
  for (const hunk of rest) {
    const label = traded ? "moved" : describeHunk(hunk).label;
    findings.push({ label, fails: true, ...hunk });
  }
  return findings;
}

function describeHunk(hunk: Hunk): { label: string } {
  if (hunk.added.length === 0) return { label: "removed" };
  if (hunk.removed.length === 0) return { label: "added" };
  const [before] = hunk.removed;
  const [after] = hunk.added;
  if (
    hunk.removed.length === 1 &&
    hunk.added.length === 1 &&
    before &&
    after &&
    LITERAL.has(before.kind) &&
    LITERAL.has(after.kind)
  ) {
    const usage = USAGE.test(before.text) || USAGE.test(after.text);
    return { label: usage ? "usage string edit" : "string literal edit" };
  }
  return { label: "changed" };
}

function sameMultiset(a: Token[], b: Token[]): boolean {
  const keys = (tokens: Token[]) => tokens.map((token) => token.key).sort();
  return JSON.stringify(keys(a)) === JSON.stringify(keys(b));
}

function sameKeys(a: Token[], b: Token[]): boolean {
  return (
    a.length === b.length && a.every((token, i) => token.key === b[i]?.key)
  );
}

function compareImports(
  base: ImportDeclaration[],
  head: ImportDeclaration[]
): Finding[] {
  const whole = (d: ImportDeclaration) =>
    `${d.clause}|${d.specifier}|${d.attributes}`;
  const left = [...base];
  const right = [...head];
  for (const declaration of [...left]) {
    const match = right.findIndex(
      (other) => whole(other) === whole(declaration)
    );
    if (match < 0) continue;
    right.splice(match, 1);
    left.splice(left.indexOf(declaration), 1);
  }
  const findings: Finding[] = [];
  const pair = (
    matches: (b: ImportDeclaration, h: ImportDeclaration) => boolean,
    report: (b: ImportDeclaration, h: ImportDeclaration) => Finding
  ) => {
    for (const before of [...left]) {
      const at = right.findIndex((after) => matches(before, after));
      if (at < 0) continue;
      findings.push(report(before, right[at] as ImportDeclaration));
      right.splice(at, 1);
      left.splice(left.indexOf(before), 1);
    }
  };
  pair(
    (b, h) => b.clause === h.clause && b.attributes === h.attributes,
    (b, h) => ({
      label: "import specifier edit",
      fails: true,
      detail: `${unquote(b.specifier)} -> ${unquote(h.specifier)}`,
      removed: b.tokens,
      added: h.tokens,
    })
  );
  pair(
    (b, h) => b.specifier === h.specifier && !b.sideEffect && !h.sideEffect,
    (b, h) => ({
      label: "import names edit",
      fails: false,
      detail: `${unquote(b.specifier)}: ${b.clause} -> ${h.clause}`,
      removed: b.tokens,
      added: h.tokens,
    })
  );
  for (const added of right) {
    findings.push({
      label: "added import",
      fails: false,
      detail: unquote(added.specifier),
      removed: [],
      added: added.tokens,
    });
  }
  for (const removed of left) {
    findings.push({
      label: removed.sideEffect ? "import removed" : "removed import",
      fails: removed.sideEffect,
      detail: unquote(removed.specifier),
      removed: removed.tokens,
      added: [],
    });
  }
  return findings;
}
