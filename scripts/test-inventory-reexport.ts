// A parent module may keep exporting a symbol a pair moved into a module of its
// own folder: `export { a, b } from "./folder/module.ts";`, or `import { a, b }
// from "./folder/module.ts";` followed by `export { a, b };`. Such a statement in
// the remainder of the base file adds no behaviour, so it is left out of the
// comparison and listed. It must name only plain symbols (no `as`, no `*`), and
// every name must be one a pair moved into the very module the statement reaches.
// Anything else added to the remainder is still compared and still fails.
import type { Finding } from "./test-inventory-finding.ts";
import { resolveLocal } from "./test-inventory-import-order.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

export type Reexports = {
  /** Tokens of the tolerated re-export statements, left out of the comparison. */
  claimed: Set<Token>;
  findings: Finding[];
};

/** `moved` maps each symbol a pair moved out of the base file to its head path. */
export function reexportsOf(
  head: ParsedSource,
  moved: ReadonlyMap<string, string>,
): Reexports {
  const result: Reexports = { claimed: new Set(), findings: [] };
  for (const statement of head.statements) {
    const names = toleratedNames(statement, head, moved);
    if (names === undefined) continue;
    statement.tokens.forEach((token) => result.claimed.add(token));
    result.findings.push({
      label: "re-export",
      fails: false,
      detail: names.join(", "),
      removed: [],
      added: statement.tokens,
    });
  }
  return result;
}

function toleratedNames(
  statement: Statement,
  head: ParsedSource,
  moved: ReadonlyMap<string, string>,
): string[] | undefined {
  const parsed = exportList(statement.code);
  if (parsed === undefined) return undefined;
  const { names, rest } = parsed;
  const from = rest[0]?.text === "from";
  if (from) {
    const [, specifier, ...after] = rest;
    if (specifier?.kind !== "string" || !endsStatement(after)) return undefined;
    const path = resolveLocal(head.file, specifier.text);
    return path !== undefined && names.every((name) => moved.get(name) === path)
      ? names
      : undefined;
  }
  if (!endsStatement(rest)) return undefined;
  // `export { a };` alone: each name must be a plain import from the moved module.
  const boundTo = (name: string) =>
    head.imports.some(
      (declaration) =>
        !declaration.sideEffect &&
        declaration.attributes === "" &&
        resolveLocal(declaration.file, declaration.specifier) ===
          moved.get(name) &&
        declaration.bindings.some(
          (binding) => binding.local === name && binding.imported === name,
        ),
    );
  return names.every((name) => moved.has(name) && boundTo(name))
    ? names
    : undefined;
}

const endsStatement = (rest: Token[]) =>
  rest.length === 0 || (rest.length === 1 && rest[0]?.text === ";");

// `export { a, b }` followed by whatever comes after the closing brace.
function exportList(
  code: Token[],
): { names: string[]; rest: Token[] } | undefined {
  if (code[0]?.text !== "export" || code[1]?.text !== "{") return undefined;
  const names: string[] = [];
  let at = 2;
  while (code[at] !== undefined && code[at]?.text !== "}") {
    const token = code[at] as Token;
    if (token.kind !== "word" || ["as", "type", "default"].includes(token.text))
      return undefined;
    names.push(token.text);
    at += 1;
    if (code[at]?.text === ",") at += 1;
    else if (code[at]?.text !== "}") return undefined;
  }
  if (code[at]?.text !== "}" || names.length === 0) return undefined;
  return { names, rest: code.slice(at + 1) };
}
