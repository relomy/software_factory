// The value of a string literal as the program sees it.
export function unquote(literal: string): string {
  return literal
    .slice(1, -1)
    .replace(
      /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\n)|(.))/gs,
      (_match, braced, unicode, hex, continuation, other) => {
        if (braced ?? unicode ?? hex) {
          return String.fromCodePoint(parseInt(braced ?? unicode ?? hex, 16));
        }
        if (continuation !== undefined) return "";
        const simple: Record<string, string> = {
          n: "\n",
          t: "\t",
          r: "\r",
          b: "\b",
          f: "\f",
          v: "\v",
          "0": "\0",
        };
        return simple[other as string] ?? (other as string);
      },
    );
}
