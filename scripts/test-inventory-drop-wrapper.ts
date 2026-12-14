// The proof of a dropped class wrapper (`--drop-wrapper <Class>.<method>`): the
// method is a forwarding wrapper at the base ref, the class has no such member at
// head, and nothing else reads it: not the rest of the base file, not the code of
// the working tree, and the head files that now call the function import it from
// the module the wrapper's parent did. `--drop-method <Class>.<method>` is the
// same for a method with a full body that moved with the pair and leaves no
// wrapper: the base method is not a wrapper, and the callers import the function
// from the pair's head file (or are that file).
import { settle, type Settled } from "./test-inventory-block-align.ts";
import type { Drop, DropLedger } from "./test-inventory-drop-ledger.ts";
import { isWrapper } from "./test-inventory-drop-shape.ts";
import type { Finding } from "./test-inventory-finding.ts";
import { localImportPath, targetOf } from "./test-inventory-import-order.ts";
import type { Token } from "./test-inventory-lexer.ts";
import {
  membersOf,
  selectMethods,
  type Method,
} from "./test-inventory-method.ts";
import { keptMethods, type KeptMethods } from "./test-inventory-method-move.ts";
import type { Side } from "./test-inventory-move.ts";
import type { ParsedSource } from "./test-inventory-source.ts";
import { unquote } from "./test-inventory-unquote.ts";

const fail = (
  label: string,
  detail: string,
  removed: Token[] = [],
  added: Token[] = [],
): Finding => ({ label, fails: true, detail, removed, added });

/** Every `.name`, `?.name` and `["name"]` of the tokens that is not in `skip`. */
function memberReferences(
  tokens: Token[],
  name: string,
  skip: ReadonlySet<Token>,
): Token[] {
  return tokens.filter((token, i) => {
    if (skip.has(token)) return false;
    const before = tokens[i - 1]?.text;
    if (token.kind === "word") {
      return token.text === name && (before === "." || before === "?.");
    }
    return (
      token.kind === "string" &&
      before === "[" &&
      tokens[i + 1]?.text === "]" &&
      unquote(token.text) === name
    );
  });
}

/** The leading comments that go with the wrapper, then the method. */
function wrapperTokens(base: ParsedSource, method: Method): Token[] {
  const tokens =
    base.statements.find((s) => s.symbols[0] === method.className)?.tokens ??
    [];
  let from = tokens.indexOf(method.tokens[0] as Token);
  while (tokens[from - 1]?.kind === "comment") from -= 1;
  return tokens.slice(from, tokens.indexOf(method.tokens.at(-1) as Token) + 1);
}

function dropOne(
  ledger: DropLedger,
  drop: Drop,
  base: ParsedSource,
  head: ParsedSource | undefined,
  moved: Set<string>,
): { gone: Token[]; findings: Finding[] } {
  const { world } = ledger;
  const flag = drop.moveTo === undefined ? "--drop-wrapper" : "--drop-method";
  const noun = drop.moveTo === undefined ? "wrapper" : "method";
  const [method] = selectMethods(base, {
    base: ledger.base,
    symbols: [drop.qualified],
  });
  if (!method || moved.has(method.qualified)) {
    throw new Error(
      `${flag} ${drop.qualified}: the method is also selected by --symbol`,
    );
  }
  if (drop.moveTo !== undefined && isWrapper(method)) {
    return {
      gone: [],
      findings: [
        fail(
          "method is a wrapper",
          `${drop.qualified}: its body is \`return ${drop.name}(this, ...)\` at ${ledger.base}, a wrapper has no body to move: use --drop-wrapper`,
          method.body,
        ),
      ],
    };
  }
  if (drop.moveTo === undefined && !isWrapper(method)) {
    return {
      gone: [],
      findings: [
        fail(
          "wrapper is not droppable",
          `${drop.qualified}: its body is not exactly \`return ${drop.name}(this, ...)\` at ${ledger.base}`,
          method.body,
        ),
      ],
    };
  }
  const gone = wrapperTokens(base, method);
  const findings: Finding[] = [];
  const kept = head
    ? membersOf(
        head.statements.find((s) => s.symbols[0] === drop.className) ?? {
          tokens: [],
          code: [],
          symbols: [],
          titles: [],
        },
      ).filter((member) => member.name === drop.name)
    : [];
  for (const member of kept) {
    findings.push(
      fail(
        `dropped ${noun} kept`,
        `${drop.qualified} is still a member of the class at head`,
        [],
        member.method?.tokens ?? [],
      ),
    );
  }
  const all = [...base.statements.flatMap((s) => s.tokens), ...base.trailing];
  const skip = new Set([...gone, ...ledger.rewritten]);
  for (const token of memberReferences(all, drop.name, skip)) {
    findings.push(
      fail(
        `${noun} still called`,
        `${drop.qualified} is read at ${ledger.base}:${token.line} outside a plain \`this.${drop.name}(...)\` call of the moved selections`,
        [token],
      ),
    );
  }
  for (const place of world.references(drop.name, ledger.base)) {
    findings.push(
      fail(
        `${noun} still called`,
        `${drop.qualified} is read at ${place}, outside the parent file`,
      ),
    );
  }
  findings.push(...importFindings(ledger, drop, base));
  return { gone, findings };
}

// The direct call reads the function the wrapper called: each head file with a
// rewritten call imports it from the same module (or is that module).
function importFindings(
  ledger: DropLedger,
  drop: Drop,
  base: ParsedSource,
): Finding[] {
  const heads = [...(ledger.heads.get(drop.qualified) ?? [])];
  if (heads.length === 0) return [];
  if (drop.moveTo !== undefined) return moveImports(ledger, drop, heads);
  const origin = base.imports.find((d) =>
    d.bindings.some((b) => b.local === drop.name),
  );
  if (!origin) {
    return [
      fail(
        "dropped wrapper function not imported",
        `${drop.qualified}: ${ledger.base} does not import ${drop.name}, so its direct call cannot be traced`,
      ),
    ];
  }
  const where = (path: string) => ledger.world.renames.get(path) ?? path;
  return heads.flatMap((path) => {
    const source = ledger.world.headOf(path);
    const imported = source.imports.some(
      (d) =>
        d.bindings.some((b) => b.local === drop.name) &&
        targetOf(d) === targetOf(origin, ledger.world.renames),
    );
    const declared =
      source.statements.some((s) => s.symbols.includes(drop.name)) &&
      localImportPath(origin) !== undefined &&
      where(localImportPath(origin) as string) === path;
    return imported || declared
      ? []
      : [
          fail(
            "dropped wrapper function not imported",
            `${path} calls ${drop.name}(...) but does not import it from ${origin.specifier} as ${ledger.base} does`,
          ),
        ];
  });
}

// A method that moved with the pair: the callers are in its head file or import it.
function moveImports(
  ledger: DropLedger,
  drop: Drop,
  heads: string[],
): Finding[] {
  return heads.flatMap((path) => {
    const imported = ledger.world
      .headOf(path)
      .imports.some(
        (d) =>
          d.bindings.some((b) => b.local === drop.name) &&
          localImportPath(d) === drop.moveTo,
      );
    return path === drop.moveTo || imported
      ? []
      : [
          fail(
            "dropped method function not imported",
            `${path} calls ${drop.name}(...) but does not import it from ${drop.moveTo}, where ${drop.qualified} moved`,
          ),
        ];
  });
}

/** What the class keeps, with the dropped wrappers taken out and the drops checked. */
export function keptClass(
  side: Side,
  methods: Method[],
  head: ParsedSource | undefined,
  base: ParsedSource,
  ledger: DropLedger | undefined,
): KeptMethods {
  const dropped = new Set(
    ledger?.drops.filter((d) => d.moveTo !== undefined).map((d) => d.qualified),
  );
  // A method moved and deleted keeps no wrapper: it leaves with its comments.
  const kept = keptMethods(
    side,
    methods.filter((method) => !dropped.has(method.qualified)),
    head,
  );
  if (!ledger) return kept;
  const moved = new Set(
    methods
      .filter((method) => !dropped.has(method.qualified))
      .map((method) => method.qualified),
  );
  const results = ledger.drops.map((drop) =>
    dropOne(ledger, drop, base, head, moved),
  );
  const gone = new Set(results.flatMap((r) => r.gone));
  return {
    side: {
      ...kept.side,
      tokens: kept.side.tokens.filter((token) => !gone.has(token)),
    },
    findings: [
      ...kept.findings,
      ...ledger.drops
        .filter((_, i) => (results[i]?.gone.length ?? 0) > 0)
        .map((drop) => ({
          label:
            drop.moveTo === undefined ? "dropped wrapper" : "dropped method",
          fails: false,
          detail: drop.qualified,
          removed: [],
          added: [],
        })),
      ...results.flatMap((r) => r.findings),
    ],
    // Dropping a member is a change to the class: every difference fails.
    settle: (compared): Settled =>
      settle(compared, { findings: [], inside: new Set() }),
  };
}
