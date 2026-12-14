// The members of the top-level classes of a source file, found from tokens, and
// the selection of whole class methods for the move proof (`--symbol
// <Class>.<method>`). Only a plain method (optionally `async` or a generator,
// named by an identifier) can be selected; accessors, static and private
// members, computed names and fields are members the proof can name but not move.
// The one exception is the constructor, selected as `--symbol
// <Class>.constructor=<function>`: it has no name, so the symbol names the head
// function it moved to.
import type { Token } from "./test-inventory-lexer.ts";
import type { ParsedSource, Statement } from "./test-inventory-source.ts";

/** A plain method of a class, with its tokens (comments included). */
export type Method = {
  className: string;
  name: string;
  /** `<Class>.<method>`, as written after `--symbol`. */
  qualified: string;
  /** The head function the member moved to: its name, or the one a constructor is given. */
  head: string;
  async?: Token;
  star?: Token;
  nameToken: Token;
  /** The `(` and `)` of the parameter list. */
  open: Token;
  close: Token;
  /** The code tokens between the parentheses. */
  params: Token[];
  /** The `{` and `}` of the body. */
  bodyOpen: Token;
  bodyClose: Token;
  /** From `async` or the name through the closing `}`. */
  tokens: Token[];
  /** Everything between the braces, comments included. */
  body: Token[];
};

/** A member by name; `ctor` is a constructor with a body, not a plain method. */
export type Member = { name: string; method?: Method; ctor?: Method };

const MODIFIERS = new Set([
  "static",
  "async",
  "get",
  "set",
  "public",
  "private",
  "protected",
  "readonly",
  "declare",
  "override",
  "abstract",
  "accessor",
]);
const CLASS_PREFIX = new Set(["export", "default", "declare", "abstract"]);
const METHOD_SYMBOL = /^[\w$]+\.[\w$]+(=[\w$]+)?$/;

/** A `--symbol` of the form `Class.method` or `Class.constructor=function`. */
export const isMethodSymbol = (symbol: string): boolean =>
  METHOD_SYMBOL.test(symbol);

/** The head function a `--symbol` moved to: `fn` of `Class.constructor=fn`, else the last name. */
export const headName = (symbol: string): string =>
  symbol.slice(Math.max(symbol.lastIndexOf("."), symbol.indexOf("=")) + 1);

/** How much a token opens (+1) or closes (-1) of brackets and template substitutions. */
export function depthChange(token: Token): number {
  if (token.kind === "template") {
    return (
      (token.text.endsWith("${") ? 1 : 0) - (token.text.startsWith("}") ? 1 : 0)
    );
  }
  if (token.kind !== "punct") return 0;
  if (["(", "[", "{"].includes(token.text)) return 1;
  return [")", "]", "}"].includes(token.text) ? -1 : 0;
}

/** The index of the token that closes the bracket opened at `at`. */
function closing(code: Token[], at: number): number {
  let depth = 0;
  for (let i = at; i < code.length; i += 1) {
    depth += depthChange(code[i] as Token);
    if (depth === 0) return i;
  }
  return code.length;
}

function classBody(
  declaration: Statement,
): { open: number; close: number } | undefined {
  const { code } = declaration;
  let at = 0;
  while (CLASS_PREFIX.has(code[at]?.text ?? "")) at += 1;
  if (code[at]?.text !== "class") return undefined;
  const open = code.findIndex((token, i) => i > at && token.text === "{");
  return open < 0 || code.at(-1)?.text !== "}"
    ? undefined
    : { open, close: code.length - 1 };
}

const isModifier = (code: Token[], at: number): boolean =>
  MODIFIERS.has(code[at]?.text ?? "") &&
  ![undefined, "(", "=", ";", ":", "}", "?", "!"].includes(code[at + 1]?.text);

/** Every member of a class statement, in source order. */
export function membersOf(declaration: Statement): Member[] {
  const body = classBody(declaration);
  if (!body) return [];
  const { code } = declaration;
  const members: Member[] = [];
  let at = body.open + 1;
  while (at < body.close) {
    const first = at;
    const modifiers: Token[] = [];
    while (isModifier(code, at)) modifiers.push(code[at++] as Token);
    const star = code[at]?.text === "*" ? code[at++] : undefined;
    const nameToken = code[at] as Token;
    if (nameToken.text === "{") {
      at = closing(code, at) + 1;
      continue;
    }
    const computed = nameToken.text === "[";
    at = computed ? closing(code, at) + 1 : at + 1;
    const open = code[at];
    const bodyAt =
      open?.text === "("
        ? code.findIndex(
            (token, i) => i > closing(code, at) && token.text === "{",
          )
        : -1;
    if (open?.text === "(" && bodyAt > 0) {
      const end = closing(code, bodyAt);
      const named =
        !computed &&
        nameToken.kind === "word" &&
        !nameToken.text.startsWith("#");
      const ctor =
        named &&
        nameToken.text === "constructor" &&
        modifiers.length === 0 &&
        !star;
      const plain =
        named &&
        nameToken.text !== "constructor" &&
        modifiers.every((token) => token.text === "async");
      const parts: Parts = {
        async: modifiers[0],
        star,
        nameToken,
        open,
        parenClose: closing(code, at),
        bodyOpen: code[bodyAt] as Token,
        bodyClose: code[end] as Token,
        first: code[first] as Token,
      };
      members.push({
        name: nameToken.text,
        ...(plain ? { method: methodOf(declaration, parts) } : {}),
        ...(ctor ? { ctor: methodOf(declaration, parts) } : {}),
      });
      at = end + 1;
      continue;
    }
    members.push({ name: computed ? "[computed]" : nameToken.text });
    // A field, or a method declaration without a body: up to its `;`.
    let depth = 0;
    for (; at < body.close; at += 1) {
      const token = code[at] as Token;
      depth += depthChange(token);
      if (depth === 0 && token.text === ";") {
        at += 1;
        break;
      }
    }
  }
  return members;
}

type Parts = {
  async: Token | undefined;
  star: Token | undefined;
  nameToken: Token;
  open: Token;
  parenClose: number;
  bodyOpen: Token;
  bodyClose: Token;
  first: Token;
};

function methodOf(declaration: Statement, parts: Parts): Method {
  const { code, tokens } = declaration;
  const className = declaration.symbols[0] as string;
  const from = tokens.indexOf(parts.first);
  const to = tokens.indexOf(parts.bodyClose);
  const bodyFrom = tokens.indexOf(parts.bodyOpen);
  const openAt = code.indexOf(parts.open);
  return {
    className,
    name: parts.nameToken.text,
    qualified: `${className}.${parts.nameToken.text}`,
    head: parts.nameToken.text,
    ...(parts.async ? { async: parts.async } : {}),
    ...(parts.star ? { star: parts.star } : {}),
    nameToken: parts.nameToken,
    open: parts.open,
    close: code[parts.parenClose] as Token,
    params: code.slice(openAt + 1, parts.parenClose),
    bodyOpen: parts.bodyOpen,
    bodyClose: parts.bodyClose,
    tokens: tokens.slice(from, to + 1),
    body: tokens.slice(bodyFrom + 1, to),
  };
}

/** Every plain method of every top-level class of the file. */
export function methodsOf(parsed: ParsedSource): Method[] {
  return parsed.statements.flatMap((statement) =>
    membersOf(statement).flatMap((member) => member.method ?? []),
  );
}

/** The constructor with a body of every top-level class of the file. */
export function constructorsOf(parsed: ParsedSource): Method[] {
  return parsed.statements.flatMap((statement) =>
    membersOf(statement).flatMap((member) => member.ctor ?? []),
  );
}

/** The names of every member of every top-level class: not imports' shadows. */
export function memberNames(parsed: ParsedSource): string[] {
  return parsed.statements.flatMap((statement) =>
    membersOf(statement).map((member) => member.name),
  );
}

/** The constructor, moved to the head function the author named. */
const movedTo = (ctor: Method, head: string): Method => ({ ...ctor, head });

/** The methods a pair selects with `--symbol <Class>.<method>`; each must exist. */
export function selectMethods(
  parsed: ParsedSource,
  pair: { base: string; symbols: string[] },
): Method[] {
  return pair.symbols.filter(isMethodSymbol).map((symbol) => {
    const [qualified = "", moved] = symbol.split("=");
    const [className = "", name = ""] = qualified.split(".");
    const declaration = parsed.statements.find(
      (s) => s.symbols[0] === className && classBody(s) !== undefined,
    );
    if (!declaration) {
      throw new Error(
        `class ${className} is not declared at top level in ${pair.base}`,
      );
    }
    if (pair.symbols.includes(className)) {
      throw new Error(
        `method ${qualified}: the whole class is also selected by --symbol`,
      );
    }
    const named = membersOf(declaration).filter((m) => m.name === name);
    if (named.length === 0) {
      throw new Error(
        `method ${qualified} is not a member of class ${className} in ${pair.base}`,
      );
    }
    const [only] = named;
    if (moved !== undefined && name !== "constructor") {
      throw new Error(
        `${symbol}: only a constructor is selected with =<head function>`,
      );
    }
    if (moved !== undefined && named.length === 1 && only?.ctor) {
      return movedTo(only.ctor, moved);
    }
    if (named.length > 1 || !only?.method) {
      throw new Error(
        `${qualified} is not a plain method in ${pair.base}: an accessor, static or private member, computed name, field or overload cannot be selected` +
          (name === "constructor"
            ? `; a constructor is selected as ${qualified}=<head function>`
            : ""),
      );
    }
    return only.method;
  });
}
