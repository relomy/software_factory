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
import { formattingFindings } from "./test-inventory-normalize.ts";
import type { Finding } from "./test-inventory-finding.ts";
import {
  compareImports,
  type ImportContext,
} from "./test-inventory-imports.ts";
import type { ImportDeclaration } from "./test-inventory-import-syntax.ts";

export type Side = {
  tokens: Token[];
  imports: ImportDeclaration[];
  /** Top-level names of the whole file the tokens come from. */
  declared?: string[];
};

/** What the proof knows beyond the two sides; see ImportContext. */
export type MoveContext = Pick<
  ImportContext,
  | "renames"
  | "lookup"
  | "elsewhere"
  | "declarationTargets"
  | "scopedOrigins"
  | "movedIn"
  | "movedReads"
> & {
  /**
   * Head tokens another pair of the head file accounts for: left out of the
   * comparison, but still the words the head's imports are checked against.
   */
  claimed?: ReadonlySet<Token>;
};

export type MoveComparison = {
  findings: Finding[];
  /** The import findings among `findings`, which a block comparison leaves alone. */
  importFindings?: Finding[];
  /** Set when the sides differ by more than the aligner will try. */
  unaligned?: string;
};

const USAGE = /\busage:|(?:^|[\s"'`[(])--[a-z][\w-]*/i;
const LITERAL = new Set(["string", "template", "regex"]);

// The names a side reads: words, but not a property after "." or "?.", which no import binds.
export function nameReferences(tokens: Token[]): Set<string> {
  return new Set(
    tokens
      .filter(
        (token, i) =>
          token.kind === "word" &&
          ![".", "?."].includes(tokens[i - 1]?.text ?? ""),
      )
      .map((token) => token.text),
  );
}

export function compareMove(
  base: Side,
  head: Side,
  context: Partial<MoveContext> = {},
): MoveComparison {
  const own = head.tokens.filter((token) => !context.claimed?.has(token));
  const ops = editScript(
    base.tokens.map((token) => token.key),
    own.map((token) => token.key),
  );
  const importFindings = compareImports(base.imports, head.imports, {
    renames: new Map(),
    lookup: false,
    elsewhere: [],
    declarationTargets: new Map(),
    ...context,
    headWords: nameReferences(head.tokens),
    baseUsed: nameReferences(base.tokens),
    baseDeclared: new Set(base.declared ?? []),
  });
  if (!ops) {
    return {
      findings: importFindings,
      importFindings,
      unaligned: `the files differ by more than ${MAX_EDITS} tokens; nothing is lined up`,
    };
  }
  return {
    findings: [
      ...classify(hunks(ops, base.tokens, own)),
      ...formattingFindings(
        base.tokens,
        own,
        ops.filter((op) => op.kind === "equal"),
      ),
      ...importFindings,
    ],
    importFindings,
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
        sameKeys(other.added, from.removed),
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
      rest.flatMap((hunk) => hunk.added),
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
