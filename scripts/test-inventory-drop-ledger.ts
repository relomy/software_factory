// The wrappers a base file drops (`--drop-wrapper`) and the calls the proof reads
// directly: every `this.<method>(args)` of a moved selection becomes
// `<method>(this, args)` before the comparison, counted per pair and listed as
// one advisory like a rename.
import type { Finding } from "./test-inventory-finding.ts";
import { lex, type Token } from "./test-inventory-lexer.ts";
import { isMethodSymbol } from "./test-inventory-method.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { isSelection } from "./test-inventory-selection.ts";
import type { ParsedSource } from "./test-inventory-source.ts";
import { isThis } from "./test-inventory-this.ts";

export type Drop = {
  className: string;
  name: string;
  qualified: string;
  /** The head file a method with a full body moves to (`--drop-method`); a wrapper has none. */
  moveTo?: string;
};

/** What the proof reads outside the parent file, and how a head file is parsed. */
export type DropWorld = {
  /** Where the working tree, outside the parent file, reads `.name`. */
  references(name: string, parent: string): string[];
  headOf(path: string): ParsedSource;
  /** Resolved base path to resolved head path of each whole-file pair. */
  renames: ReadonlyMap<string, string>;
};

/** Rewrites the calls of the dropped wrappers in the code of one pair. */
export type Rewriter = {
  rewrite(tokens: Token[], className: string | undefined): Token[];
  findings(): Finding[];
};

/** The wrappers one base file drops and the calls that were read directly. */
export type DropLedger = {
  base: string;
  drops: Drop[];
  rewritten: Set<Token>;
  /** The head files holding a rewritten call, per dropped member. */
  heads: Map<string, Set<string>>;
  world: DropWorld;
  rewriter(head: string): Rewriter;
};

// A token standing where `at` stands, as the proof orders moved tokens by offset.
const standing = (token: Token, at: Token): Token => {
  const { file, start, end, line, endLine } = at;
  return { ...token, file, start, end, line, endLine };
};

/** `--drop-method` also lists its method among the symbols, so twice means `--symbol` as well. */
export const selectedTwice = (
  pairs: PairSpec[],
  base: string,
  qualified: string,
): boolean =>
  pairs
    .filter((p) => p.base === base)
    .flatMap((p) => p.symbols)
    .filter((symbol) => symbol === qualified).length > 1;

/** One ledger per base file whose pairs name a `--drop-wrapper` or `--drop-method`. */
export function dropLedgers(
  pairs: PairSpec[],
  world: DropWorld,
): Map<string, DropLedger> {
  const ledgers = new Map<string, DropLedger>();
  for (const pair of pairs) {
    const named: { qualified: string; moveTo?: string }[] = [
      ...(pair.dropWrappers ?? []).map((qualified) => ({ qualified })),
      ...(pair.dropMethods ?? []).map((qualified) => ({
        qualified,
        moveTo: pair.head,
      })),
    ];
    for (const { qualified, moveTo } of named) {
      const flag = moveTo === undefined ? "--drop-wrapper" : "--drop-method";
      if (!isMethodSymbol(qualified) || qualified.includes("=")) {
        throw new Error(`${flag} ${qualified}: takes <Class>.<method>`);
      }
      if (!pairs.some((p) => p.base === pair.base && isSelection(p))) {
        throw new Error(
          `${flag} ${qualified}: needs a --symbol, --test or --block on a --pair of ${pair.base}`,
        );
      }
      const [className = "", name = ""] = qualified.split(".");
      const ledger = ledgers.get(pair.base) ?? ledgerOf(pair.base, world);
      const seen = ledger.drops.find((d) => d.qualified === qualified);
      if (seen && (seen.moveTo === undefined) !== (moveTo === undefined)) {
        throw new Error(
          `${qualified}: --drop-wrapper and --drop-method name the same method`,
        );
      }
      if (moveTo !== undefined && selectedTwice(pairs, pair.base, qualified)) {
        throw new Error(
          `--drop-method ${qualified}: the method is also selected by --symbol`,
        );
      }
      if (!seen) ledger.drops.push({ className, name, qualified, moveTo });
      ledgers.set(pair.base, ledger);
    }
  }
  return ledgers;
}

function ledgerOf(base: string, world: DropWorld): DropLedger {
  const ledger: DropLedger = {
    base,
    drops: [],
    rewritten: new Set(),
    heads: new Map(),
    world,
    rewriter(head) {
      const counts = new Map<string, number>();
      return {
        rewrite(tokens, className) {
          const result: Token[] = [];
          for (let i = 0; i < tokens.length; i += 1) {
            const [self, dot, name, open, next] = tokens.slice(
              i,
              i + 5,
            ) as Token[];
            const drop =
              name?.kind === "word" &&
              dot?.text === "." &&
              open?.text === "(" &&
              isThis(tokens, i)
                ? ledger.drops.find(
                    (d) => d.className === className && d.name === name.text,
                  )
                : undefined;
            if (!drop || !self) {
              result.push(tokens[i] as Token);
              continue;
            }
            // `this.m(a)` reads `m(this, a)`; the rename then reads `runner` for `this`.
            const call = [name as Token, open as Token, self];
            if (next?.text !== ")") call.push(...lex(",", "drop"));
            result.push(...call.map((token) => standing(token, self)));
            ledger.rewritten.add(name as Token);
            ledger.heads.set(
              drop.qualified,
              (ledger.heads.get(drop.qualified) ?? new Set()).add(head),
            );
            counts.set(drop.qualified, (counts.get(drop.qualified) ?? 0) + 1);
            i += 3;
          }
          return result;
        },
        findings: () =>
          [...counts].map(([qualified, count]) => ({
            label: "dropped wrapper call",
            fails: false,
            advisory: true,
            detail: `this.${qualified.split(".")[1]}(...) -> ${qualified.split(".")[1]}(this, ...) (${count} call${count === 1 ? "" : "s"})`,
            removed: [],
            added: [],
          })),
      };
    },
  };
  return ledger;
}
