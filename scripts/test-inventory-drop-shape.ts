// The shape of a class method at the base ref, for `--drop-wrapper` (a method
// that is exactly a forwarding wrapper), `--drop-method` (a method with a full
// body, which moves and leaves no wrapper) and `--preflight`, which reads both
// from the base alone.
import type { Method } from "./test-inventory-method.ts";
import { sameTokens, wrapperBody } from "./test-inventory-method-move.ts";

/** The method's body is exactly `return fn(this, ...)`, optionally awaited. */
export const isWrapper = (method: Method): boolean =>
  sameTokens(
    method.body,
    wrapperBody(
      method,
      method.body.some((token) => token.text === "await"),
    ),
  );
