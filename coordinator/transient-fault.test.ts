// What counts as a transient fault (ADR 0009, #858 D4): a closed list of causes, matched by closed codes at their origin
// (a Node network error code, or a typed error an origin throws for a cause it classified). Everything else, a
// message that merely reads like one included, is deterministic and is never retried.
import assert from "node:assert/strict";
import test from "node:test";
import {
  isTransientCause,
  TRANSIENT_CAUSES,
  TransientFaultError,
  transientCauseOf,
} from "./transient-fault.ts";

const withCode = (code: string, cause?: unknown) =>
  Object.assign(new Error(`failed: ${code}`), { code, cause });

test("the closed list names the causes the operator decided", () => {
  assert.deepEqual(
    [...TRANSIENT_CAUSES],
    ["provider-rate-limit", "provider-outage", "network", "runner"],
  );
});

test("a network error code is a network fault", () => {
  for (const code of [
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
  ])
    assert.equal(transientCauseOf(withCode(code)), "network", code);
});

test("a code on the error's cause is matched too", () => {
  assert.equal(
    transientCauseOf(
      new Error("fetch failed", { cause: withCode("ECONNRESET") }),
    ),
    "network",
  );
});

test("an origin that classified a cause throws a typed error that names it", () => {
  for (const cause of TRANSIENT_CAUSES)
    assert.equal(
      transientCauseOf(new TransientFaultError(cause, "classified")),
      cause,
    );
});

test("a message that reads like a transient fault, an unknown code and a non-error are deterministic", () => {
  assert.equal(
    transientCauseOf(new Error("429 rate limit exceeded")),
    undefined,
  );
  assert.equal(transientCauseOf(new Error("service unavailable")), undefined);
  assert.equal(transientCauseOf(withCode("ENOENT")), undefined);
  assert.equal(transientCauseOf({ code: "ECONNRESET" }), undefined);
  assert.equal(transientCauseOf("ECONNRESET"), undefined);
  assert.equal(transientCauseOf(undefined), undefined);
});

test("isTransientCause accepts exactly the closed list", () => {
  for (const cause of TRANSIENT_CAUSES)
    assert.equal(isTransientCause(cause), true);
  for (const value of ["timeout", "", undefined, null, 3, "toString"])
    assert.equal(isTransientCause(value), false, String(value));
});
