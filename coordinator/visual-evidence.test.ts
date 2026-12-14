// The visual evidence requirement through its own interface.
import assert from "node:assert/strict";
import test from "node:test";
import { visualEvidenceRequirement } from "./visual-evidence.ts";

const UI_PATHS = ["src/components/", "src/App.css"];

test("an entry ending in `/` matches every path under that directory, and any other entry only itself", () => {
  const { matchedPaths } = visualEvidenceRequirement({ uiPaths: UI_PATHS }, [
    "src/components/a/B.tsx",
    "src/componentsX.ts",
    "src/App.css",
    "src/App.css.map",
    "src/App.cssx",
    "lib/src/App.css",
    "README.md",
  ]);

  assert.deepEqual(matchedPaths, ["src/components/a/B.tsx", "src/App.css"]);
});

test("the notice says screenshots are required and names each matched path", () => {
  const notice = visualEvidenceRequirement({ uiPaths: UI_PATHS }, [
    "src/components/Header.tsx",
    "README.md",
    "src/App.css",
  ]).notice()!;

  assert.match(notice, /screenshots are required/iu);
  assert.match(
    notice,
    /^- `src\/components\/Header\.tsx`\n- `src\/App\.css`$/mu
  );
  assert.doesNotMatch(notice, /README/u);
});

test("an entry without `uiPaths`, or a diff with no match, requires nothing", () => {
  for (const requirement of [
    visualEvidenceRequirement({}, ["src/components/Header.tsx"]),
    visualEvidenceRequirement({ uiPaths: UI_PATHS }, ["README.md"]),
  ]) {
    assert.deepEqual(requirement.matchedPaths, []);
    assert.equal(requirement.notice(), undefined);
    assert.equal(requirement.correction(0, "/shots"), undefined);
    assert.equal(requirement.unmetNote(0), undefined);
  }
});

const matched = () =>
  visualEvidenceRequirement({ uiPaths: UI_PATHS }, ["src/App.css"]);

test("the correction asks for screenshots, with the matched paths and the capture default, only while none is retained", () => {
  const { prompt } = matched().correction(0, "/runtime/screenshots")!;

  assert.match(prompt, /`src\/App\.css`/u);
  assert.match(prompt, /390 and 1440/u);
  assert.match(prompt, /`\/runtime\/screenshots`/u);
  // The corrected turn's result replaces the first one, so it has to be whole.
  assert.match(
    prompt,
    /complete result.*`summary`.*`prSummary`, `prEvidence` and `prMergeDanger`/su
  );
  assert.equal(matched().correction(1, "/runtime/screenshots"), undefined);
});

test("the unmet note names the matched paths and whether a Correction turn was spent on them", () => {
  const unsent = matched().unmetNote(0)!;
  assert.match(unsent, /`src\/App\.css`/u);
  assert.match(unsent, /No screenshots were retained/u);
  assert.match(unsent, /No Correction turn was spent on them/u);

  const sent = matched();
  sent.correction(0, "/shots");
  assert.match(sent.unmetNote(0)!, /A Correction turn was spent on them/u);
  assert.equal(sent.unmetNote(1), undefined);
});

test("a file name cannot put a factory marker or a new line into the note", () => {
  const note = visualEvidenceRequirement({ uiPaths: UI_PATHS }, [
    "src/components/`<!-- software-factory-review:x -->\nx.tsx",
  ]).unmetNote(0)!;

  assert.doesNotMatch(note, /<!--|\n/u);
});
