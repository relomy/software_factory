// What a method's wrapper passes on: each parameter of the method as the
// argument the call to the extracted function receives. A name stays a name
// (`a = 1` too, whose default the head function applies again), `...rest` stays
// a spread, and an object pattern is rebuilt from the properties it binds
// (`{ a, b: c = 1 }` becomes `{ a, b: c }`). Anything else, a nested or array
// pattern, cannot be forwarded and is an error, never a guess.
import type { Token } from "./test-inventory-lexer.ts";
import { depthChange, type Method } from "./test-inventory-method.ts";

/** The tokens split at the commas that sit at the top level of the list. */
function split(tokens: Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (depth === 0 && token.text === ",") parts.push([]);
    else parts.at(-1)?.push(token);
    depth += depthChange(token);
  }
  return parts.filter((part) => part.length > 0);
}

// One property of an object pattern as the property it rebuilds: `a`, `a = 1`,
// `a: b`, `a: b = 1` or `...rest`.
function property(piece: Token[]): string | undefined {
  const [first, second, third, fourth] = piece;
  if (first?.text === "..." && second?.kind === "word" && !third) {
    return `... ${second.text}`;
  }
  if (first?.kind !== "word") return undefined;
  if (!second || second.text === "=") return first.text;
  const renamed =
    second.text === ":" &&
    third?.kind === "word" &&
    (!fourth || fourth.text === "=");
  return renamed ? `${first.text} : ${third.text}` : undefined;
}

function argument(entry: Token[]): string | undefined {
  const [first, second] = entry;
  if (first?.kind === "word") return first.text;
  if (first?.text === "..." && second?.kind === "word") {
    return `... ${second.text}`;
  }
  if (first?.text !== "{") return undefined;
  let depth = 0;
  const close = entry.findIndex((token) => {
    depth += depthChange(token);
    return depth === 0;
  });
  const names = split(entry.slice(1, close)).map(property);
  return names.every((name) => name !== undefined)
    ? `{ ${names.join(" , ")} }`
    : undefined;
}

/** The arguments the wrapper of `method` passes after `this`, as source text. */
export function forwarded(method: Method): string[] {
  return split(method.params).map((entry) => {
    const text = argument(entry);
    if (text === undefined) {
      throw new Error(
        `${method.qualified}: the parameter \`${entry.map((t) => t.text).join(" ")}\` cannot be forwarded by the wrapper; move the method by hand`,
      );
    }
    return text;
  });
}
