// Imports in a move proof, compared apart from the code by what they bind and
// where they point. A move may add imports; an import that points a name at a
// different module, or binds it differently, is a difference. Relative
// specifiers are resolved against each file's directory, so a path that changed
// only because the module lives elsewhere still reaches the same target.
import type { Finding } from "./test-inventory-finding.ts";
import type {
  Binding,
  ImportDeclaration,
} from "./test-inventory-import-syntax.ts";
import {
  compareImportOrder,
  localImportPath,
  targetOf,
} from "./test-inventory-import-order.ts";
import { unquote } from "./test-inventory-unquote.ts";

export type ImportContext = {
  /** Resolved base path to resolved head path, for each whole-file pair. */
  renames: Map<string, string>;
  /** The base imports are only a lookup (a seam): none counts as removed. */
  lookup: boolean;
  /** Identifiers the head code uses. */
  headWords: Set<string>;
  /** Identifiers the base side uses, other than as a property name. */
  baseUsed: Set<string>;
  /** Names the base files declare at top level. */
  baseDeclared: Set<string>;
  /** Head paths that hold declarations from the paired base file. */
  declarationTargets: ReadonlyMap<string, string>;
  /** For a scoped proof, the base file whose code starts each head file. */
  scopedOrigins?: ReadonlyMap<string, string>;
  /** Imports of the other head files that took part of the same base file. */
  elsewhere: ImportDeclaration[];
  /** True for a binding of a name a move brought into this head file from that import's module. */
  movedIn?: (binding: Binding, declaration: ImportDeclaration) => boolean;
  /** For an --into-existing destination: names its moved code reads; an added import binds one or fails. */
  movedReads?: ReadonlySet<string>;
};

type Candidate = { declaration: ImportDeclaration; binding: Binding };
type Add = (finding: Finding) => void;
const UNREAD = "import the move does not read";

export function compareImports(
  base: ImportDeclaration[],
  head: ImportDeclaration[],
  context: ImportContext,
): Finding[] {
  const findings: Finding[] = [];
  const add: Add = (finding) => findings.push(finding);
  const spent = new Set<Binding | ImportDeclaration>();
  const byLocal = new Map<string, Candidate[]>();
  for (const declaration of base) {
    for (const binding of declaration.bindings) {
      byLocal.set(binding.local, [
        ...(byLocal.get(binding.local) ?? []),
        { declaration, binding },
      ]);
    }
  }
  // The same file reached at a new name: a rename that is a pair of this proof.
  const renamed = (b: ImportDeclaration, h: ImportDeclaration) =>
    targetOf(b, context.renames) === targetOf(h);

  findings.push(
    ...compareImportOrder(base, head, context.renames, context.scopedOrigins),
  );
  for (const declaration of head) {
    const failures: string[] = [];
    const missing: Binding[] = [];
    const rewrites: string[] = [];
    let fresh = true;
    let counterpart: ImportDeclaration | undefined;
    const reached = (before: ImportDeclaration) => {
      fresh = false;
      counterpart ??= before;
      if (targetOf(before) !== targetOf(declaration)) {
        if (renamed(before, declaration)) rewrites.push(before.specifier);
        else failures.push(before.specifier);
      } else if (before.specifier !== declaration.specifier) {
        rewrites.push(before.specifier);
      }
    };
    if (declaration.sideEffect) {
      const sideEffects = base.filter((b) => b.sideEffect && !spent.has(b));
      const same = sideEffects.find(
        (b) => targetOf(b) === targetOf(declaration),
      );
      const match = same ?? (context.lookup ? undefined : sideEffects[0]);
      if (match) {
        spent.add(match);
        reached(match);
      }
    }
    for (const binding of declaration.bindings) {
      const candidates = (byLocal.get(binding.local) ?? []).filter(
        (c) => !spent.has(c.binding),
      );
      const sameName = candidates.filter(
        (c) => c.binding.imported === binding.imported,
      );
      const found =
        sameName.find(
          (c) => targetOf(c.declaration) === targetOf(declaration),
        ) ??
        sameName[0] ??
        candidates[0];
      if (!found) {
        missing.push(binding);
        continue;
      }
      spent.add(found.binding);
      if (found.binding.imported !== binding.imported) {
        fresh = false;
        counterpart ??= found.declaration;
        add(
          edit("import binding edit", true, declaration, found.declaration, {
            detail: `${binding.local}: ${found.binding.imported} -> ${binding.imported}`,
          }),
        );
      } else reached(found.declaration);
    }
    reportEdits(add, counterpart, declaration, failures, rewrites);
    for (const binding of missing) {
      const expected = context.declarationTargets.get(binding.local);
      if (
        expected &&
        context.baseUsed.has(binding.local) &&
        (localImportPath(declaration) !== expected ||
          binding.imported !== binding.local)
      ) {
        add({
          label: "import specifier edit",
          fails: true,
          detail: `${binding.local}: expected ${binding.local} from ${expected}, found ${binding.imported} from ${unquote(declaration.specifier)}`,
          removed: [],
          added: declaration.tokens,
        });
      }
      const known =
        byLocal.has(binding.local) || context.baseDeclared.has(binding.local);
      if (context.baseUsed.has(binding.local) && !known) {
        add({
          label: "import shadows a name the base uses",
          fails: true,
          detail: binding.local,
          removed: [],
          added: declaration.tokens,
        });
      }
    }
    const reads = context.movedReads;
    const unread = missing.filter((b) => reads?.has(b.local) === false);
    const unused = reads && (declaration.sideEffect || unread.length > 0);
    if (!fresh && missing.length > 0) {
      add({
        label: unused ? UNREAD : "added import binding",
        fails: Boolean(unused),
        detail: `${(unused ? unread : missing).map((b) => b.local).join(", ")} from ${unquote(declaration.specifier)}`,
        removed: [],
        added: declaration.tokens,
      });
    }
    if (fresh) {
      add({
        label: unused ? UNREAD : "added import",
        fails: Boolean(unused),
        detail: unquote(declaration.specifier),
        removed: [],
        added: [...declaration.comments, ...declaration.tokens],
      });
    } else if (counterpart) {
      const kept = counterpart.comments.length > 0;
      if (kept && !sameComments(counterpart, declaration)) {
        add(edit("import comment edit", true, declaration, counterpart, {}));
      } else if (!kept && declaration.comments.length > 0) {
        add({
          label: "added import comment",
          fails: false,
          removed: [],
          added: declaration.comments,
        });
      }
    }
  }
  if (!context.lookup) reportRemoved(base, spent, head, context, add);
  return findings;
}

function reportEdits(
  add: Add,
  before: ImportDeclaration | undefined,
  after: ImportDeclaration,
  failures: string[],
  rewrites: string[],
): void {
  if (!before) return;
  const to = unquote(after.specifier);
  if (failures.length > 0) {
    add(
      edit("import specifier edit", true, after, before, {
        detail: `${unquote(failures[0] as string)} -> ${to}`,
      }),
    );
  }
  if (rewrites.length > 0) {
    add(
      edit("import path edit", false, after, before, {
        detail: `${unquote(rewrites[0] as string)} -> ${to}`,
      }),
    );
  }
}

// Base imports that nothing at head took over.
function reportRemoved(
  base: ImportDeclaration[],
  spent: Set<Binding | ImportDeclaration>,
  head: ImportDeclaration[],
  context: ImportContext,
  add: Add,
): void {
  const provided = new Set(head.flatMap((h) => h.bindings.map((b) => b.local)));
  for (const declaration of base) {
    const dropped = [...declaration.comments, ...declaration.tokens];
    if (declaration.sideEffect) {
      if (spent.has(declaration)) continue;
      const kept = context.elsewhere.some(
        (other) => targetOf(other) === targetOf(declaration),
      );
      add({
        label: kept ? "removed import" : "import removed",
        fails: !kept,
        detail: unquote(declaration.specifier),
        removed: dropped,
        added: [],
      });
      continue;
    }
    const lost = declaration.bindings.filter(
      (b) => !spent.has(b) && !provided.has(b.local),
    );
    const here = lost.filter((b) => context.movedIn?.(b, declaration));
    const used = lost.filter(
      (b) => context.headWords.has(b.local) && !here.includes(b),
    );
    const names = (bindings: Binding[]) =>
      `${bindings.map((b) => b.local).join(", ")} from ${unquote(declaration.specifier)}`;
    if (here.length > 0) {
      add({
        label: "moved-in import",
        fails: false,
        detail: names(here),
        removed: dropped,
        added: [],
      });
    }
    if (used.length > 0) {
      add({
        label: "import removed (still used)",
        fails: true,
        detail: names(used),
        removed: dropped,
        added: [],
      });
    }
    const rest = lost.filter((b) => !used.includes(b) && !here.includes(b));
    if (rest.length > 0) {
      add({
        label: "removed import",
        fails: false,
        detail: names(rest),
        removed: dropped,
        added: [],
      });
    }
  }
}

function edit(
  label: string,
  fails: boolean,
  after: ImportDeclaration,
  before: ImportDeclaration,
  extra: { detail?: string },
): Finding {
  return {
    label,
    fails,
    ...extra,
    removed: [...before.comments, ...before.tokens],
    added: [...after.comments, ...after.tokens],
  };
}

function sameComments(a: ImportDeclaration, b: ImportDeclaration): boolean {
  const keys = (d: ImportDeclaration) => d.comments.map((c) => c.key);
  return JSON.stringify(keys(a)) === JSON.stringify(keys(b));
}
