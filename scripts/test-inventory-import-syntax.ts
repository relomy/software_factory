// What an import declaration binds and where it points, read from its tokens.
import type { Token } from "./test-inventory-lexer.ts";

export type Binding = {
  local: string;
  /** `default`, `*`, or the exported name; `type ` precedes it for type-only. */
  imported: string;
};

export type ImportDeclaration = {
  specifier: string;
  /** Everything between `import` and the module specifier, `from` included. */
  clause: string;
  /** Import attributes after the module specifier. */
  attributes: string;
  tokens: Token[];
  /** Comments directly before or after the declaration. */
  comments: Token[];
  bindings: Binding[];
  file: string;
  sideEffect: boolean;
};

export function asImport(
  code: Token[],
  file: string,
): ImportDeclaration | undefined {
  if (code[0]?.text !== "import") return undefined;
  const second = code[1];
  if (!second || second.text === "(" || second.text === ".") return undefined;
  const at = code.findIndex((token, i) => i > 0 && token.kind === "string");
  const specifier = code[at];
  if (!specifier) return undefined;
  const clauseTokens = code.slice(1, at);
  return {
    specifier: specifier.text,
    clause: clauseTokens.map((token) => token.key).join(" "),
    attributes: code
      .slice(at + 1)
      .filter((token) => token.text !== ";")
      .map((token) => token.key)
      .join(" "),
    tokens: code,
    comments: [],
    bindings: bindingsOf(clauseTokens),
    file,
    sideEffect: clauseTokens.length === 0,
  };
}

// `type A, B`, `a, { b, c as d, type e }`, `* as ns`: what an import binds.
function bindingsOf(clause: Token[]): Binding[] {
  const words = clause.filter((token) => token.text !== "from");
  const bindings: Binding[] = [];
  const typeOnly =
    words[0]?.text === "type" && ![",", "from"].includes(words[1]?.text ?? ",")
      ? "type "
      : "";
  let at = typeOnly ? 1 : 0;
  while (at < words.length) {
    const token = words[at] as Token;
    if (token.text === "*" && words[at + 1]?.text === "as") {
      bindings.push({
        local: words[at + 2]?.text ?? "",
        imported: `${typeOnly}*`,
      });
      at += 3;
    } else if (token.text === "{") {
      at += 1;
      while (at < words.length && words[at]?.text !== "}") {
        let item = words[at] as Token;
        let kind = typeOnly;
        if (
          item.text === "type" &&
          words[at + 1] &&
          ![",", "}", "as"].includes(words[at + 1]!.text)
        ) {
          kind = "type ";
          at += 1;
          item = words[at] as Token;
        }
        const local = words[at + 1]?.text === "as" ? words[at + 2] : item;
        bindings.push({
          local: local?.text ?? "",
          imported: `${kind}${item.text}`,
        });
        at += words[at + 1]?.text === "as" ? 3 : 1;
        if (words[at]?.text === ",") at += 1;
      }
      at += 1;
    } else if (token.kind === "word") {
      bindings.push({ local: token.text, imported: `${typeOnly}default` });
      at += 1;
    } else {
      at += 1;
    }
  }
  return bindings;
}
