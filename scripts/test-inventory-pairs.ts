// The move proof over explicitly paired files. A pair names a base file and a
// head file; for a seam or a split it also names the symbols or test titles that
// moved, so one base file can pair with several head files. Each pair is
// compared in order on both sides (test-inventory-move.ts); the titles of a base
// file that is split across head files are accounted for exactly once.
import { settle } from "./test-inventory-block-align.ts";
import { compareExtraction } from "./test-inventory-block-extraction.ts";
import { proveSource } from "./test-inventory-block-source.ts";
import {
  guardBlockConflicts,
  guardBlockOverlaps,
  selectBlocks,
  type Block,
  type BlockSpec,
  type Substitution,
} from "./test-inventory-block.ts";
import { dropLedgers } from "./test-inventory-drop-ledger.ts";
import { keptClass } from "./test-inventory-drop-wrapper.ts";
import { claimedByOthers } from "./test-inventory-head-claims.ts";
import { selectMethods } from "./test-inventory-method.ts";
import { functionGates } from "./test-inventory-function-gate.ts";
import { movedMethods } from "./test-inventory-method-move.ts";
import { compareMove } from "./test-inventory-move.ts";
import type { MoveProof } from "./test-inventory-move-report.ts";
import {
  destinations,
  headView,
} from "./test-inventory-pairs/into-existing.ts";
import { reexportsOf } from "./test-inventory-reexport.ts";
import { Tally } from "./test-inventory-tally.ts";
import {
  accountForTests,
  declaredIn,
  isSelection,
  remainderSide,
  selectStatements,
  sideOfStatements,
  wholeSide,
} from "./test-inventory-selection.ts";
import {
  advise,
  prepareHead,
  type HeadText,
} from "./test-inventory-type-strip.ts";
import {
  parseSource,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

export type { MoveProof };

export type PairSpec = {
  base: string;
  head: string;
  /** Top-level declarations moved from the base file; with `tests`, the selection. */
  symbols: string[];
  /** Titles of the top-level `test(` calls moved from the base file. */
  tests: string[];
  /** Blocks of statements moved out of a function of the base file. */
  blocks: BlockSpec[];
  /** Substitutions the blocks of this pair are expected to make (`--rename`). */
  renames: Substitution[];
  /** `<Class>.<method>` wrappers the base file drops (`--drop-wrapper`). */
  dropWrappers?: string[];
  /** Full-body methods moved and deleted (`--drop-method`); also in `symbols`. */
  dropMethods?: string[];
  /** The head file exists at base (`--into-existing`); without a selection, its own code. */
  intoExisting?: boolean;
  /** Differences in the rest of the base file are advisory, not failures (`--advisory-rest`). */
  advisoryRest?: boolean;
};

export type PairSources = {
  baseRef: string;
  /** The file's text at the base ref, or undefined when it is not there. */
  readBase(path: string): string | undefined;
  /** The file's text in the working tree, or undefined when it is not there. */
  readHead(path: string): string | undefined;
  /** The `.name` references of the working tree's code outside `parent`, as `path:line`. */
  references(name: string, parent: string): string[];
};

export type ProveOptions = {
  /** Strip types from `.ts` heads first; see test-inventory-type-strip.ts. */
  stripTypes?: boolean;
  /** Omit the source lines of tolerated findings from each block. */
  summary?: boolean;
};

/** --advisory-rest relaxes the remainder of a base file, so every pair of it must carry the flag or none. */
function guardAdvisoryRest(pairs: PairSpec[]): void {
  for (const pair of pairs) {
    if (pair.advisoryRest && pair.symbols.length + pair.tests.length === 0) {
      throw new Error(
        `--advisory-rest needs a --symbol or --test on ${pair.base}=${pair.head}`,
      );
    }
  }
  // A class keeps a wrapper for a moved method, so a method left behind cannot be told from a copy.
  for (const pair of pairs.filter((p) => p.advisoryRest)) {
    const method = pair.symbols.find((symbol) => symbol.includes("."));
    if (method) {
      throw new Error(
        `--advisory-rest cannot be used with the class method ${method} on ${pair.base}=${pair.head}`,
      );
    }
  }
  for (const { base } of pairs.filter((p) => p.advisoryRest)) {
    if (pairs.some((p) => p.base === base && !p.advisoryRest)) {
      throw new Error(
        `--advisory-rest makes the rest of ${base} advisory: give it to every --pair of ${base}`,
      );
    }
  }
}

export function proveMoves(
  given: PairSpec[],
  sources: PairSources,
  options: ProveOptions = {},
): MoveProof {
  guardBlockConflicts(given);
  guardAdvisoryRest(given);
  const pairs = destinations(given, sources);
  // The text compared on the head side: as written, or stripped of its types.
  const prepared = new Map<string, HeadText | undefined>();
  const prepare = (path: string): HeadText | undefined => {
    if (!prepared.has(path)) {
      const text = sources.readHead(path);
      prepared.set(
        path,
        text === undefined
          ? undefined
          : prepareHead(path, text, options.stripTypes === true),
      );
    }
    return prepared.get(path);
  };
  const readHead = (path: string) => prepare(path)?.text;
  // A `.ts` base is stripped like its head, so both sides are stripped code.
  const parsedBases = new Map<
    string,
    { parsed: ParsedSource; error?: string }
  >();
  const baseEntry = (path: string) => {
    const cached = parsedBases.get(path);
    if (cached) return cached;
    const text = sources.readBase(path);
    if (text === undefined) {
      throw new Error(`${path} is not in ${sources.baseRef}`);
    }
    const base = prepareHead(path, text, options.stripTypes === true);
    const entry = { parsed: parseSource(path, base.text), error: base.error };
    parsedBases.set(path, entry);
    return entry;
  };
  const baseOf = (path: string): ParsedSource => baseEntry(path).parsed;
  // One parse per head file, so pairs of the same head file share its statements.
  const heads = new Map<string, ReturnType<typeof headFile>>();
  const headFile = (path: string) => {
    const head = prepare(path);
    if (head === undefined) {
      throw new Error(`${path} is not in the working tree`);
    }
    return { ...wholeSide([{ path, text: head.text }]), prepared: head };
  };
  const headOf = (path: string) => {
    if (!heads.has(path)) heads.set(path, headFile(path));
    return heads.get(path) as ReturnType<typeof headFile>;
  };
  // A whole-file pair renames its base file, so an import of it may follow.
  const renames = new Map(
    pairs.filter((p) => !isSelection(p)).map((p) => [p.base, p.head]),
  );
  const run = new Tally(options.summary === true);
  const taken = new Map<string, Set<Statement>>();
  const targets = new Map<string, Map<string, string>>();
  // Per base file, each symbol a pair moved out of it, and the head path it moved to.
  const movedTo = new Map<string, Map<string, string>>();
  const blocksOf = new Map<string, Block[]>();
  const selected = pairs.map((pair) => {
    const parsed = baseOf(pair.base);
    if (!isSelection(pair)) return undefined;
    const statements = selectStatements(parsed, pair);
    const blocks = selectBlocks(parsed, pair);
    const methods = selectMethods(parsed, pair);
    blocksOf.set(pair.base, [...(blocksOf.get(pair.base) ?? []), ...blocks]);
    const all = taken.get(pair.base) ?? new Set<Statement>();
    const byName =
      targets.get(pair.base) ??
      new Map(declaredIn([parsed]).map((name) => [name, pair.base]));
    const moved = movedTo.get(pair.base) ?? new Map<string, string>();
    for (const statement of statements) {
      all.add(statement);
      for (const name of statement.symbols) {
        byName.set(name, pair.head);
        moved.set(name, pair.head);
      }
    }
    for (const method of methods) byName.set(method.head, pair.head);
    movedTo.set(pair.base, moved);
    taken.set(pair.base, all);
    targets.set(pair.base, byName);
    return { statements, blocks, methods };
  });
  for (const [path, blocks] of blocksOf) guardBlockOverlaps(path, blocks);
  const ledgers = dropLedgers(pairs, {
    references: sources.references,
    renames,
    headOf: (path) => headOf(path).parsed[0]!,
  });
  const drops = pairs.map((p) => ledgers.get(p.base)?.rewriter(p.head));
  const extractions = pairs.map((pair, index) => {
    const blocks = selected[index]?.blocks ?? [];
    return blocks.length > 0
      ? compareExtraction(
          blocks,
          pair.renames,
          headOf(pair.head).parsed[0]!,
          drops[index],
        )
      : undefined;
  });
  const claimed = claimedByOthers(
    pairs.map((pair, index) => ({
      pair,
      head: headOf(pair.head).parsed[0]!,
      homes: extractions[index]?.homes ?? [],
    })),
  );
  pairs.forEach((pair, index) => {
    const parsed = baseOf(pair.base);
    const head = headOf(pair.head);
    if (run.stripError(baseEntry(pair.base).error, head.prepared.error)) return;
    const choice = selected[index];
    const moved = movedMethods(
      choice
        ? sideOfStatements(parsed, choice.statements, choice.blocks)
        : remainderSide(parsed, new Set()),
      choice?.methods ?? [],
      pair.renames,
      drops[index],
      head.parsed[0],
    );
    const view = headView(pairs, index, head, claimed[index], baseOf);
    const compared = compareMove(moved.side, view.side, {
      renames,
      lookup: choice !== undefined,
      elsewhere: [],
      declarationTargets: targets.get(pair.base) ?? new Map(),
      claimed: claimed[index],
      movedIn: view.movedIn,
      movedReads: view.movedReads,
    });
    const extraction = extractions[index];
    const settled = extraction ? settle(compared, extraction) : undefined;
    const final = settled?.result ?? compared;
    const gates = [
      ...moved.gate(final, settled?.gated),
      ...functionGates(final, choice?.statements ?? [], head.parsed[0]),
    ];
    const result = advise(moved.merge(final), [view.prepared], new Set(gates));
    run.add(`${view.title} -> ${pair.head}`, result, [parsed], head.parsed);
  });
  // What a seam or split leaves behind is compared like what it moves.
  for (const [path, statements] of taken) {
    const parsed = baseOf(path);
    const kept = prepare(path);
    if (run.stripError(baseEntry(path).error, kept?.error)) continue;
    const head =
      kept === undefined ? undefined : wholeSide([{ path, text: kept.text }]);
    const blocks = blocksOf.get(path) ?? [];
    // A re-export of a moved symbol is not a change: leave it out and list it.
    const reexports = head?.parsed[0]
      ? reexportsOf(head.parsed[0], movedTo.get(path) ?? new Map())
      : undefined;
    const methods = selected.flatMap((s, i) =>
      pairs[i]?.base === path ? (s?.methods ?? []) : [],
    );
    const left = keptClass(
      remainderSide(parsed, statements, blocks),
      methods,
      head?.parsed[0],
      parsed,
      ledgers.get(path),
    );
    const searched = compareMove(
      left.side,
      head?.side ?? { tokens: [], imports: [] },
      {
        renames,
        lookup: false,
        declarationTargets: targets.get(path) ?? new Map(),
        elsewhere: pairs
          .filter((p) => p.base === path)
          .flatMap((p) => headOf(p.head).side.imports),
        claimed: reexports?.claimed,
      },
    );
    const compared = {
      ...searched,
      findings: [
        ...(reexports?.findings ?? []),
        ...left.findings,
        ...searched.findings,
      ],
    };
    const settled =
      blocks.length > 0 && head
        ? proveSource(compared, blocks, head.parsed[0]!)
        : left.settle(compared);
    const advised = advise(
      settled?.result ?? compared,
      kept ? [kept] : [],
      settled?.gated,
    );
    // --advisory-rest: what changed beside the move is listed, not a gate.
    // A moved symbol still declared here is a copy, not a move: that fails.
    const leftBehind = head?.parsed[0]
      ? declaredIn([head.parsed[0]]).flatMap((name) => {
          const to = movedTo.get(path)?.get(name);
          return to === undefined || to === path
            ? []
            : [
                {
                  label: "moved symbol left behind",
                  fails: true,
                  detail: `${name} moved to ${to} but is still declared in ${path}`,
                  removed: [],
                  added: [],
                },
              ];
        })
      : [];
    const result = pairs.some((p) => p.base === path && p.advisoryRest)
      ? {
          ...advised,
          findings: [
            ...advised.findings.map((f) =>
              f.fails ? { ...f, fails: false, advisory: true } : f,
            ),
            ...leftBehind,
          ],
        }
      : advised;
    const where = head ? path : `${path} (deleted at head)`;
    run.add(
      `remainder of ${path} -> ${where}`,
      result,
      [parsed],
      head?.parsed ?? [],
    );
  }
  const problems = accountForTests(pairs, sources.readBase, readHead);
  return run.summary(problems, given.length);
}
