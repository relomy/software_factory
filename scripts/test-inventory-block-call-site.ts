import { literalDefault } from "./test-inventory-block-wrapper.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { Statement } from "./test-inventory-source.ts";

const DECLARATIONS = new Set(["const", "let", "var"]);

/** The slot permits only a direct call and its result binding or return. */
export function calls(
  { code }: Statement,
  callee: string | undefined,
): boolean {
  if (callee === undefined) return false;
  const end = code.at(-1)?.text === ";" ? code.length - 1 : code.length;
  const first = code[0]?.text ?? "";
  if (first === "return") {
    return (
      code[0]?.endLine === code[1]?.line && callEnd(code, 1, callee) === end
    );
  }
  if (DECLARATIONS.has(first)) {
    const target = bindingEnd(code, 1);
    if (code[target]?.text !== "=") return false;
    const start = target + 1;
    if (first === "let" && target === 2 && code[start]?.text === "(") {
      return destructuringInitializer(code, start + 1, end, callee);
    }
    return callEnd(code, start, callee) === end;
  }
  const assignment = code[0]?.kind === "word" && code[1]?.text === "=";
  return callEnd(code, assignment ? 2 : 0, callee) === end;
}

/** `let name = ({ ... } = await callee(...)).property;` */
function destructuringInitializer(
  code: Token[],
  start: number,
  end: number,
  callee: string,
): boolean {
  const pattern = patternEnd(code, start);
  if (code[pattern]?.text !== "=" || code[pattern + 1]?.text !== "await") {
    return false;
  }
  const close = callEnd(code, pattern + 1, callee);
  return (
    close === end - 3 &&
    code[close]?.text === ")" &&
    code[close + 1]?.text === "." &&
    code[close + 2]?.kind === "word"
  );
}

// The arguments are opaque. Scan their parentheses solely to find the
// end of the direct call, ignoring parentheses in strings and templates.
function callEnd(code: Token[], start: number, callee: string): number {
  const name = code[start]?.text === "await" ? start + 1 : start;
  if (code[name]?.kind !== "word" || code[name]?.text !== callee) return -1;
  if (code[name + 1]?.text !== "(") return -1;
  let depth = 1;
  for (let index = name + 2; index < code.length; index += 1) {
    const token = code[index] as Token;
    if (token.kind !== "punct") continue;
    if (token.text === "(") depth += 1;
    else if (token.text === ")") depth -= 1;
    if (depth === 0) return index + 1;
  }
  return -1;
}

function bindingEnd(code: Token[], start: number): number {
  return code[start]?.kind === "word" ? start + 1 : patternEnd(code, start);
}

// Read a binding pattern with static keys and literal defaults. In the
// assignment form, this also excludes targets that would write to a member.
function patternEnd(code: Token[], start: number): number {
  const open = code[start]?.text;
  if (open !== "{" && open !== "[") return -1;
  const array = open === "[";
  const close = array ? "]" : "}";
  let index = start + 1;
  while (index < code.length) {
    const text = code[index]?.text;
    if (text === close) return index + 1;
    if (array && text === ",") {
      index += 1;
      continue;
    }
    if (text === "...") {
      if (!array && code[index + 1]?.kind !== "word") return -1;
      const rest = bindingEnd(code, index + 1);
      return code[rest]?.text === close ? rest + 1 : -1;
    }
    index = array ? bindingEnd(code, index) : propertyEnd(code, index);
    if (index < 0) return -1;
    if (code[index]?.text === "=") {
      const length = literalDefault(code, index);
      if (length === 0) return -1;
      index += length + 1;
    }
    if (code[index]?.text === close) return index + 1;
    if (code[index]?.text !== ",") return -1;
    index += 1;
  }
  return -1;
}

function propertyEnd(code: Token[], start: number): number {
  const key = code[start]?.kind;
  if (key !== "word" && key !== "string" && key !== "number") return -1;
  if (code[start + 1]?.text === ":") return bindingEnd(code, start + 2);
  return key === "word" ? start + 1 : -1;
}
