import assert from "node:assert/strict";
import test from "node:test";
import { credentialToken, requireWriterCredential } from "./writer-session.ts";

test("credentialToken accepts a string or a { token } object and rejects blank or non-string tokens", () => {
  assert.equal(credentialToken("secret"), "secret");
  assert.equal(credentialToken({ token: "secret" }), "secret");
  for (const bad of [
    undefined,
    null,
    "",
    "  \n",
    {},
    { token: " " },
    { token: 3 },
    3,
  ])
    assert.equal(credentialToken(bad), undefined, JSON.stringify(bad));
});

test("requireWriterCredential returns the token when one is supplied", () => {
  assert.equal(requireWriterCredential("secret"), "secret");
  assert.equal(
    requireWriterCredential({ token: "secret" }, { allowGhFallback: false }),
    "secret"
  );
  assert.equal(
    requireWriterCredential("secret", { allowGhFallback: true }),
    "secret"
  );
});

test("requireWriterCredential fails closed without a credential unless the gh fallback is explicitly allowed", () => {
  const message = /explicit scoped credential/;
  for (const missing of [undefined, "", " ", {}])
    assert.throws(() => requireWriterCredential(missing), message);
  assert.throws(
    () => requireWriterCredential(undefined, { allowGhFallback: false }),
    message
  );
  assert.throws(() => requireWriterCredential(undefined, {}), message);
  assert.equal(
    requireWriterCredential(undefined, { allowGhFallback: true }),
    null
  );
});
