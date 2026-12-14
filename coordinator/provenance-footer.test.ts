import assert from "node:assert/strict";
import { test } from "node:test";
import { readProvenanceFooter } from "./provenance-footer.ts";

const modelOf = (body: string | null | undefined) =>
  readProvenanceFooter(body).model;

test("reads a Model: entry alone on the last line", () => {
  assert.equal(
    modelOf("Fix it.\n\nModel: `codex/gpt-6.1-terra`"),
    "codex/gpt-6.1-terra",
  );
});

const FACTORY_OPS =
  "Filed by factory_ops job `nightly` · Explore prompt: `architecture-review` · Model: `codex/gpt-6-luna`";

test("reads a Model: entry among the footer's other entries", () => {
  assert.equal(modelOf(`Body.\n\n${FACTORY_OPS}`), "codex/gpt-6-luna");
});

test("reads a hand-typed footer the same as one factory_ops wrote", () => {
  const typed =
    "From my phone\r\n\r\nFiled by factory_ops job `nightly` · Explore prompt: `architecture-review` · Model: `codex/gpt-6-luna`  \r\n\r\n";

  assert.equal(modelOf(typed), "codex/gpt-6-luna");
  assert.deepEqual(
    readProvenanceFooter(typed),
    readProvenanceFooter(`Body.\n\n${FACTORY_OPS}`),
  );
});

test("takes the last non-blank line, past trailing blank lines and CRLF", () => {
  assert.equal(
    modelOf("Body.\r\n\r\nModel: `codex/gpt-6-luna` \r\n  \r\n\r\n"),
    "codex/gpt-6-luna",
  );
});

test("selects nothing without a Model: entry on the last line", () => {
  for (const body of [
    "",
    "  \n\n",
    null,
    undefined,
    "Just a request.",
    "Body.\n\nFiled by factory_ops job `nightly`",
    "Model: `codex/gpt-6-luna`\n\nMore text.",
    "Model: sonnet\n\nFiled by factory_ops job `nightly`",
  ])
    assert.equal(modelOf(body), undefined, JSON.stringify(body));
});

test("refuses a second Model: entry", () => {
  for (const footer of [
    "Model: `codex/gpt-6-luna` · Model: `codex/gpt-6.1-terra`",
    "Model: `codex/gpt-6-luna` · Model: `codex/gpt-6-luna`",
    "Model: `codex/gpt-6-luna` · Model: sonnet",
  ])
    assert.throws(() => modelOf(footer), /Duplicate Model: entry/u, footer);
});

test("refuses a Model: entry that is not in the exact form", () => {
  for (const footer of [
    "Model: sonnet",
    "Model: ``",
    "Model:",
    "Model:`codex/gpt-6-luna`",
    "  Model: `codex/gpt-6-luna`",
    "Model: `codex/gpt-6-luna`.",
    "Filed by factory_ops job `nightly` · Model: codex/gpt-6-luna",
  ])
    assert.throws(
      () => modelOf(footer),
      /Malformed Model: entry.*expected Model: `provider\/model`/u,
      footer,
    );
});
