// The fields a moved constructor assigns (`this.x = ...`): the head function
// must assign the same fields in the same order. A dropped, added or reordered
// assignment is a gate of its own, with a label that says what the constructor
// must still do, beside the body gate of test-inventory-method-gate.ts.
import type { Finding } from "./test-inventory-finding.ts";
import type { Token } from "./test-inventory-lexer.ts";
import type { Method } from "./test-inventory-method.ts";
import type { ParsedSource } from "./test-inventory-source.ts";

/** The field names `<owner>.<field> =` assigns, in source order. */
function assigned(code: Token[], owner: string): string[] {
  return code.flatMap((token, i) =>
    token.text === owner &&
    token.kind === "word" &&
    code[i - 1]?.text !== "." &&
    code[i + 1]?.text === "." &&
    code[i + 2]?.kind === "word" &&
    code[i + 3]?.text === "="
      ? [(code[i + 2] as Token).text]
      : [],
  );
}

/** A `super` left in a moved constructor: the function reads no parent class. */
export function superGuards(method: Method, moved: Token[]): Finding[] {
  const at = moved.findIndex(
    (token, i) =>
      token.text === "super" &&
      token.kind === "word" &&
      moved[i - 1]?.text !== ".",
  );
  return method.name === "constructor" && at >= 0
    ? [
        {
          label: "super in a moved constructor",
          fails: true,
          detail: `${method.qualified}: a function has no \`super\`; move the constructor by hand`,
          removed: [method.nameToken],
          added: [],
        },
      ]
    : [];
}

/** The failing finding when the head function does not assign what the constructor did. */
export function assignmentGuards(
  method: Method,
  head: ParsedSource | undefined,
): Finding[] {
  const guard = (detail: string): Finding[] => [
    {
      label: "constructor assignments differ",
      fails: true,
      detail: `${method.qualified}: ${detail}`,
      removed: [method.nameToken],
      added: [],
    },
  ];
  const declaration = head?.statements.find((s) =>
    s.symbols.includes(method.head),
  );
  if (!declaration) {
    return guard(`no function ${method.head} at head`);
  }
  const open = declaration.code.findIndex((token) => token.text === "(");
  const lead = declaration.code[open + 1]?.text ?? "";
  const was = assigned(method.body, "this");
  const now = assigned(declaration.code, lead);
  return was.join(",") === now.join(",")
    ? []
    : guard(
        `this.<field> assigned [${was.join(", ")}], ${lead}.<field> assigned [${now.join(", ")}]`,
      );
}
