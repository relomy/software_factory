// The Explore prompt selection step: which prompt a request issue's provenance footer chooses.
import assert from "node:assert/strict";
import test from "node:test";
import { selectExplorePrompt } from "./explore-prompt-selection.ts";

const ENTRY = "Explore prompt: `architecture-review`";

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
    ENTRY,
    `Filed by factory_ops job \`weekly-review\` · ${ENTRY}`,
    // A bad Model: entry is the model choice's to refuse, never prompt selection's.
    `${ENTRY} · Model: nonsense`,
    `Model: \`a/b\` · ${ENTRY} · Model: \`c/d\``,
  ];
  for (const footer of footers)
    assert.deepEqual(
      selectExplorePrompt({ body: `Review.\r\n\r\n${footer}\r\n\r\n` }),
      { prompt: "architecture-review" },
      footer
    );
});

test("a repeated Explore prompt entry selects the ordinary prompt with a note", () => {
  const selection = selectExplorePrompt({ body: `${ENTRY} · ${ENTRY}` });
  assert.equal(selection.prompt, "exploration");
  assert.match(selection.note!, /malformed or repeated/u);
});
