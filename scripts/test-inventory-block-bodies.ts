// The function bodies a block is selected from or moved to: the top-level
// functions of a file and the methods of its top-level classes. A method's
// declaration is the method alone, not its class.
import {
  isMethodSymbol,
  methodsOf,
  selectMethods,
  type Method,
} from "./test-inventory-method.ts";
import type { Token } from "./test-inventory-lexer.ts";
import {
  groupStatements,
  type ParsedSource,
  type Statement,
} from "./test-inventory-source.ts";

export type FunctionBody = {
  name: string;
  declaration: Statement;
  inner: Statement[];
};

/** The body a `--block` names: a top-level function, or `<Class>.<method>`. */
export function bodyOf(
  parsed: ParsedSource,
  symbol: string,
  base: string,
): FunctionBody {
  if (isMethodSymbol(symbol)) {
    const [method] = selectMethods(parsed, { base, symbols: [symbol] });
    return methodBody(method as Method, parsed.text);
  }
  const body = functionsOf(parsed).find((f) => f.name === symbol);
  if (!body) {
    throw new Error(
      `block function ${symbol} is not declared at top level in ${base}`,
    );
  }
  return body;
}

// One stand-in statement per method, so every block of a method shares it.
const declarations = new WeakMap<Token, Statement>();

/**
 * A method as a function body. Its declaration is the method alone (signature
 * and braces), not the class: the rest of the class is compared with the rest
 * of the head's, like any remainder.
 */
function methodBody(
  { qualified, nameToken, tokens, body }: Method,
  text: string,
) {
  const declaration = declarations.get(nameToken) ?? {
    tokens,
    code: tokens.filter((token) => token.kind !== "comment"),
    symbols: [],
    titles: [],
  };
  declarations.set(nameToken, declaration);
  return {
    name: qualified,
    declaration,
    inner: groupStatements(body, text).statements,
  };
}

/** The top-level functions of a file and the methods of its top-level classes, by name (`Class.method`). */
export function bodiesOf(parsed: ParsedSource): FunctionBody[] {
  return [
    ...functionsOf(parsed),
    ...methodsOf(parsed).map((method) => methodBody(method, parsed.text)),
  ];
}

/** The top-level function declarations of a file, with their body statements. */
export function functionsOf(parsed: ParsedSource): FunctionBody[] {
  return parsed.statements.flatMap((declaration) => {
    const { code } = declaration;
    const keyword = code.findIndex((t) => t.text === "function");
    const params = code.findIndex((t) => t.text === "(");
    const name = declaration.symbols[0];
    if (name === undefined || keyword < 0 || keyword > params) return [];
    let depth = 0;
    let open: Token | undefined;
    for (const [index, token] of code.entries()) {
      if (token.text === "(") depth += 1;
      else if (token.text === ")") depth -= 1;
      else if (
        token.text === "{" &&
        depth === 0 &&
        code[index - 1]?.text === ")"
      ) {
        open = token;
        break;
      }
    }
    const close = code.at(-1);
    if (!open || close?.text !== "}") return [];
    const inside = declaration.tokens.slice(
      declaration.tokens.indexOf(open) + 1,
      declaration.tokens.indexOf(close),
    );
    return [
      {
        name,
        declaration,
        inner: groupStatements(inside, parsed.text).statements,
      },
    ];
  });
}
