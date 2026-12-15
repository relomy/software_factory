// The visual evidence requirement through its own interface.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CAPTURE_WIDTHS,
  visualEvidenceRequirement,
} from "./visual-evidence.ts";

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

test("an entry ending in `*` matches any path starting with the text before it, and a `*` elsewhere is literal", () => {
  const { matchedPaths } = visualEvidenceRequirement(
    { uiPaths: ["src/lib/live*", "src/*/x.ts", "a*b"] },
    [
      "src/lib/liveModel.ts",
      "src/lib/live",
      "src/lib/livePlayers.ts",
      "src/lib/other.ts",
      "src/lib/sub/liveX.ts",
      "src/a/x.ts",
      "a-b",
    ],
  );

  assert.deepEqual(matchedPaths, [
    "src/lib/liveModel.ts",
    "src/lib/live",
    "src/lib/livePlayers.ts",
  ]);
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
    /^- `src\/components\/Header\.tsx`\n- `src\/App\.css`$/mu,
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
    assert.equal(requirement.unmetNote(0, "unspent"), undefined);
  }
});

const matched = () =>
  visualEvidenceRequirement({ uiPaths: UI_PATHS }, ["src/App.css"]);

test("the correction asks for screenshots, with the matched paths and the capture default, only while none is retained", () => {
  const { prompt } = matched().correction(0, "/runtime/screenshots")!;

  assert.match(prompt, /`src\/App\.css`/u);
  assert.ok(prompt.includes(CAPTURE_WIDTHS), prompt);
  assert.match(prompt, /`\/runtime\/screenshots`/u);
  // The corrected turn's result replaces the first one, so it has to be whole.
  assert.match(
    prompt,
    /complete result.*`summary`.*`prSummary`, `prEvidence` and `prMergeDanger`/su,
  );
  assert.equal(matched().correction(1, "/runtime/screenshots"), undefined);
});

test("the unmet note names the matched paths and what became of the Correction turn, as the caller says", () => {
  const requirement = matched();
  // Asking for a correction records nothing: the caller says whether the turn was spent.
  requirement.correction(0, "/shots");

  const unspent = requirement.unmetNote(0, "unspent")!;
  assert.match(unspent, /`src\/App\.css`/u);
  assert.match(unspent, /No screenshots were retained/u);
  assert.match(unspent, /No Correction turn was spent on them\./u);
  assert.match(
    requirement.unmetNote(0, "spent")!,
    /A Correction turn was spent on them\./u,
  );
  assert.match(
    requirement.unmetNote(0, "unusable-reply")!,
    /A Correction turn was spent on them, and its reply was unusable\./u,
  );
  assert.equal(requirement.unmetNote(1, "spent"), undefined);
});

test("a file name cannot put a factory marker or a new line into the note", () => {
  const note = visualEvidenceRequirement({ uiPaths: UI_PATHS }, [
    "src/components/`<!-- software-factory-review:x -->\nx.tsx",
  ]).unmetNote(0, "unspent")!;

  assert.doesNotMatch(note, /<!--|\n/u);
});
