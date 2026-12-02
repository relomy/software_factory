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

export type Drop = { className: string; name: string; qualified: string };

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

/** One ledger per base file whose pairs name a `--drop-wrapper`. */
export function dropLedgers(
  pairs: PairSpec[],
  world: DropWorld
): Map<string, DropLedger> {
  const ledgers = new Map<string, DropLedger>();
  for (const pair of pairs) {
    for (const qualified of pair.dropWrappers ?? []) {
      if (!isMethodSymbol(qualified)) {
        throw new Error(`--drop-wrapper ${qualified}: takes <Class>.<method>`);
      }
      if (!pairs.some((p) => p.base === pair.base && isSelection(p))) {
        throw new Error(
          `--drop-wrapper ${qualified}: needs a --symbol, --test or --block on a --pair of ${pair.base}`
        );
      }
      const [className = "", name = ""] = qualified.split(".");
      const ledger = ledgers.get(pair.base) ?? ledgerOf(pair.base, world);
      if (!ledger.drops.some((d) => d.qualified === qualified)) {
        ledger.drops.push({ className, name, qualified });
      }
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
              i + 5
            ) as Token[];
            const drop =
              name?.kind === "word" &&
              dot?.text === "." &&
              open?.text === "(" &&
              isThis(tokens, i)
                ? ledger.drops.find(
                    (d) => d.className === className && d.name === name.text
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
              (ledger.heads.get(drop.qualified) ?? new Set()).add(head)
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
