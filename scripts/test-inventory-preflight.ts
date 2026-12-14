// `--preflight`: the planned selections of a move proof, checked against the base
// ref alone, before any head file or module exists. For each selection it says
// whether it resolves at base, whether the flag fits the shape of what it names
// (`--drop-wrapper` needs a wrapper, `--drop-method` a full body, and neither
// may also be a `--symbol`), and how many lines it selects.
import {
  guardBlockConflicts,
  guardBlockOverlaps,
  selectBlocks,
  type Block,
} from "./test-inventory-block.ts";
import { selectedTwice } from "./test-inventory-drop-ledger.ts";
import { isWrapper } from "./test-inventory-drop-shape.ts";
import type { Token } from "./test-inventory-lexer.ts";
import { isMethodSymbol, selectMethods } from "./test-inventory-method.ts";
import { blockLabel } from "./test-inventory-pair-label.ts";
import type { PairSpec } from "./test-inventory-pairs.ts";
import { insideRepo, pairSources } from "./test-inventory-run.ts";
import { isSelection, selectStatements } from "./test-inventory-selection.ts";
import { parseSource, type ParsedSource } from "./test-inventory-source.ts";
import { prepareHead } from "./test-inventory-type-strip.ts";
import { git } from "./test-inventory-worktree.ts";
import { realpathSync } from "node:fs";
import { errorMessageText } from "../coordinator/error-output.ts";

type Checked = { name: string; shape: string; lines: number; problem?: string };

const linesOf = (tokens: Token[]): number => {
  const [first] = tokens;
  const last = tokens.at(-1);
  return first && last ? last.endLine - first.line + 1 : 0;
};
const message = (error: unknown) =>
  errorMessageText(error).replaceAll(/\s*\n\s*/g, "; ");

function attempt(name: string, check: () => Omit<Checked, "name">): Checked {
  try {
    return { name, ...check() };
  } catch (error) {
    return { name, shape: "unresolved", lines: 0, problem: message(error) };
  }
}

function method(parsed: ParsedSource, pair: PairSpec, symbol: string) {
  // The whole class as a `--symbol` of the pair is a conflict `selectMethods` names.
  const owners = pair.symbols.filter((name) => !isMethodSymbol(name));
  const [found] = selectMethods(parsed, {
    base: pair.base,
    symbols: [symbol, ...owners],
  });
  if (!found) throw new Error(`${symbol} is not a method of ${pair.base}`);
  return found;
}

/** Every selection of one pair, checked against the parsed base file. */
function checkPair(
  pair: PairSpec,
  pairs: PairSpec[],
  parsed: ParsedSource,
): Checked[] {
  const dropMethods = pair.dropMethods ?? [];
  // `--drop-method` also lists its method among the symbols.
  const symbols = [...pair.symbols];
  for (const name of dropMethods) {
    const at = symbols.indexOf(name);
    if (at >= 0) symbols.splice(at, 1);
  }
  const sameBase = pairs.filter((p) => p.base === pair.base);
  const named = (list: (p: PairSpec) => string[] | undefined, name: string) =>
    sameBase.some((p) => list(p)?.includes(name));
  const symbolOf = (name: string) =>
    sameBase.some((p) => {
      const rest = [...p.symbols];
      for (const drop of p.dropMethods ?? []) {
        const at = rest.indexOf(drop);
        if (at >= 0) rest.splice(at, 1);
      }
      return rest.includes(name);
    });
  const checked: Checked[] = [];
  for (const symbol of symbols) {
    checked.push(
      attempt(`--symbol ${symbol}`, () => {
        if (!isMethodSymbol(symbol)) {
          const found = selectStatements(parsed, {
            ...pair,
            symbols: [symbol],
            tests: [],
          });
          return {
            shape: "top-level declaration",
            lines: found.reduce((sum, s) => sum + linesOf(s.code), 0),
          };
        }
        const found = method(parsed, pair, symbol);
        return {
          shape: symbol.includes("=")
            ? "constructor"
            : isWrapper(found)
              ? "method, wrapper body"
              : "method, full body",
          lines: linesOf(found.tokens),
        };
      }),
    );
  }
  for (const title of pair.tests) {
    checked.push(
      attempt(`--test ${JSON.stringify(title)}`, () => ({
        shape: "test",
        lines: selectStatements(parsed, {
          ...pair,
          symbols: [],
          tests: [title],
        })
          .map((s) => linesOf(s.code))
          .reduce((sum, n) => sum + n, 0),
      })),
    );
  }
  for (const spec of pair.blocks) {
    checked.push(
      attempt(`--block "${blockLabel(spec).slice("block ".length)}"`, () => {
        if (symbols.length + pair.tests.length > 0) {
          throw new Error(
            "a --block cannot share a --pair with --symbol or --test",
          );
        }
        // Another pair of the base may not move this block's function whole.
        const others: PairSpec[] = [];
        for (const p of sameBase)
          if (p !== pair) others.push({ ...p, blocks: [] });
        guardBlockConflicts([
          { ...pair, symbols: [], tests: [], blocks: [spec] },
          ...others,
        ]);
        const [block] = selectBlocks(parsed, { ...pair, blocks: [spec] });
        return { shape: "block", lines: linesOf(block?.tokens ?? []) };
      }),
    );
  }
  for (const qualified of pair.dropWrappers ?? []) {
    checked.push(
      attempt(`--drop-wrapper ${qualified}`, () => {
        const found = method(parsed, pair, qualified);
        const problems = [
          !isMethodSymbol(qualified) || qualified.includes("=")
            ? "takes <Class>.<method>"
            : "",
          isWrapper(found)
            ? ""
            : `not a wrapper at base: its body is not exactly \`return ${found.name}(this, ...)\`; a full body moves with --drop-method`,
          symbolOf(qualified) ? "the method is also selected by --symbol" : "",
          sameBase.some(isSelection)
            ? ""
            : `needs a --symbol, --test or --block on a --pair of ${pair.base}`,
          named((p) => p.dropMethods, qualified)
            ? "the method is also named by --drop-method"
            : "",
        ].filter(Boolean);
        return {
          shape: isWrapper(found) ? "wrapper" : "full body",
          lines: linesOf(found.tokens),
          ...(problems.length > 0 ? { problem: problems.join("; ") } : {}),
        };
      }),
    );
  }
  for (const qualified of dropMethods) {
    checked.push(
      attempt(`--drop-method ${qualified}`, () => {
        const found = method(parsed, pair, qualified);
        const problems = [
          !isMethodSymbol(qualified) || qualified.includes("=")
            ? "takes <Class>.<method>"
            : "",
          isWrapper(found)
            ? "a wrapper has no body to move: use --drop-wrapper"
            : "",
          selectedTwice(pairs, pair.base, qualified)
            ? "the method is also selected by --symbol"
            : "",
          named((p) => p.dropWrappers, qualified)
            ? "the method is also named by --drop-wrapper"
            : "",
        ].filter(Boolean);
        return {
          shape: isWrapper(found) ? "wrapper" : "full body",
          lines: linesOf(found.tokens),
          ...(problems.length > 0 ? { problem: problems.join("; ") } : {}),
        };
      }),
    );
  }
  return checked;
}

export function preflight(
  pairs: PairSpec[],
  baseRef: string,
  readBase: (path: string) => string | undefined,
  stripTypes: boolean,
): { exitCode: number; output: string } {
  const lines: string[] = [`preflight: ${baseRef} only; no head file is read`];
  let total = 0;
  let count = 0;
  let invalid = 0;
  const bad = (text: string) => {
    invalid += 1;
    lines.push(`  INVALID ${text}`);
  };
  const files = new Map<string, ParsedSource | string>();
  const parsedAt = (path: string): ParsedSource | string => {
    const cached = files.get(path);
    if (cached) return cached;
    const text = readBase(path);
    const base =
      text === undefined ? undefined : prepareHead(path, text, stripTypes);
    const result =
      text === undefined
        ? `${path} is not in ${baseRef}`
        : (base?.error ?? parseSource(path, base?.text ?? text));
    files.set(path, result);
    return result;
  };
  pairs.forEach((pair, index) => {
    lines.push(`pair ${index + 1}: ${pair.base} -> ${pair.head}`);
    const parsed = parsedAt(pair.base);
    if (typeof parsed === "string") return bad(parsed);
    if (!pairs.some((p) => p.base === pair.base && isSelection(p))) {
      lines.push("  whole-file pair: no selection");
    }
    for (const item of checkPair(pair, pairs, parsed)) {
      count += 1;
      total += item.lines;
      if (item.problem !== undefined) bad(`${item.name}: ${item.problem}`);
      else {
        lines.push(
          `  ok      ${item.name}: ${item.shape}, ${item.lines} lines`,
        );
      }
    }
    // Overlap is only a question once every block resolves.
    let blocks: Block[] | undefined;
    try {
      blocks = pair.blocks.flatMap((spec) =>
        selectBlocks(parsed, { ...pair, blocks: [spec] }),
      );
    } catch {
      return;
    }
    try {
      guardBlockOverlaps(pair.base, blocks);
    } catch (error) {
      bad(message(error));
    }
  });
  lines.push(
    `selected: ${total} lines in ${count} selections, ${invalid} invalid`,
  );
  lines.push(
    invalid === 0
      ? `RESULT: PASS (preflight: ${count} selections, ${total} lines)`
      : `RESULT: FAIL (exit 1): ${invalid} invalid`,
  );
  return { exitCode: invalid === 0 ? 0 : 1, output: `${lines.join("\n")}\n` };
}

export function runPreflight(options: {
  cwd: string;
  baseRef: string;
  stripTypes: boolean;
  pairs: PairSpec[];
}): { exitCode: number; output: string } {
  if (options.pairs.length === 0) {
    throw new Error("--preflight needs at least one --pair");
  }
  const root = git(options.cwd, ["rev-parse", "--show-toplevel"]).trim();
  const cwd = realpathSync(options.cwd);
  const pairs = options.pairs.map((pair) => ({
    ...pair,
    base: insideRepo(root, cwd, pair.base),
    head: insideRepo(root, cwd, pair.head),
  }));
  const sources = pairSources(root, options.baseRef);
  return preflight(
    pairs,
    options.baseRef,
    sources.readBase,
    options.stripTypes,
  );
}
