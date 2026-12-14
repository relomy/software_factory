// The Explore prompt selection step: which prompt a request issue's provenance footer chooses.
import assert from "node:assert/strict";
import test from "node:test";
import { selectExplorePrompt } from "./explore-prompt-selection.ts";

const ENTRY = "Explore prompt: `architecture-review`";
const FILED = "Filed by factory_ops job `weekly-review`";

test("the ordinary Explore prompt is returned, with no note, when the footer has no Explore prompt entry", () => {
  const issues = [
    undefined,
    {},
    { body: null },
    { title: "Plain", body: "Please look into this." },
    { body: "Filed by factory_ops job `weekly-review`" },
    // Only the last non-blank line is the footer.
    { body: `${ENTRY}\n\nPlease look into this.` },
    { title: ENTRY, body: "Please look into this." },
  ];
  for (const issue of issues)
    assert.deepEqual(selectExplorePrompt(issue), { prompt: "exploration" });
});

test("the architecture-review entry is selected from the footer, whatever its other entries hold", () => {
  const footers = [
    `${FILED} · ${ENTRY}`,
    `${ENTRY} · ${FILED}`,
    // A bad Model: entry is the model choice's to refuse, never prompt selection's.
    `${FILED} · ${ENTRY} · Model: nonsense`,
    `Model: \`a/b\` · ${FILED} · ${ENTRY} · Model: \`c/d\``,
  ];
  for (const footer of footers)
    assert.deepEqual(
      selectExplorePrompt({ body: `Review.\r\n\r\n${footer}\r\n\r\n` }),
      { prompt: "architecture-review" },
      footer,
    );
});

test("a repeated Explore prompt entry selects the ordinary prompt with a note", () => {
  const selection = selectExplorePrompt({ body: `${ENTRY} · ${ENTRY}` });
  assert.equal(selection.prompt, "exploration");
  assert.match(selection.note!, /malformed or repeated/u);
});

test("an Explore prompt entry without a Filed by entry selects the ordinary prompt with the unknown-name note", () => {
  const footers = [
    ENTRY,
    `${ENTRY} · Model: nonsense`,
    `Model: \`a/b\` · ${ENTRY}`,
  ];
  for (const footer of footers) {
    const selection = selectExplorePrompt({ body: `Review.\n\n${footer}` });
    assert.equal(selection.prompt, "exploration", footer);
    assert.equal(
      selection.note,
      "The request footer's `Explore prompt:` entry names `architecture-review`, which is not a known prompt, so this ran as an ordinary Explore.",
      footer,
    );
  }
});

test("a footer on the last line of a body with an unclosed code fence is still the footer", () => {
  const body = `Review.\n\n\`\`\`\n${FILED} · ${ENTRY}`;
  assert.deepEqual(selectExplorePrompt({ body }), {
    prompt: "architecture-review",
  });
});
