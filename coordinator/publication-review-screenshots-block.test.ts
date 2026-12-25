import assert from "node:assert/strict";
import test from "node:test";
import {
  BEFORE_REASONS,
  beforeNoteFor,
  type BeforeReason,
} from "./before-reasons.ts";
import {
  existingReviewScreenshotsBlock,
  withReviewScreenshotsBlock,
} from "./publication.ts";

const START = "<!-- software-factory:review-screenshots -->";
const END = "<!-- /software-factory:review-screenshots -->";
const FOOTER =
  "<!-- software-factory-run:t -->\nCloses #1\nStarting commit: a\nHead: b\n";
const PLACEHOLDER =
  "Screenshots: pending review (implementation has no browser)";
const CODE = "a".repeat(40);
const HEAD = "b".repeat(40);

const shots = (overrides: Record<string, unknown> = {}) => ({
  runId: "run-1",
  codeCommit: CODE,
  head: CODE,
  evidence: { rung: "fixture-route" as const },
  images: [
    { name: "home.png", url: "https://x/home.png?raw=true" },
    { name: "list.png", url: "https://x/list.png?raw=true" },
  ],
  ...overrides,
});

const body = (evidence: string) =>
  `## Summary\nS\n\n## Evidence\n${evidence}\n\n## Merge Danger\nD\n\n${FOOTER}`;

const blocks = (text: string) => text.split(START).length - 1;

test("a block replaces the placeholder line, bare and backticked", () => {
  for (const line of [PLACEHOLDER, `\`${PLACEHOLDER}\``, `${PLACEHOLDER}.`]) {
    const result = withReviewScreenshotsBlock(body(line), shots());
    assert.doesNotMatch(result, /pending review/u);
    assert.equal(blocks(result), 1);
    assert.match(
      result,
      /\| `home\.png` \| !\[home\.png\]\(https:\/\/x\/home\.png\?raw=true\) \|/u,
    );
    assert.match(result, /\| `list\.png` \| !\[list\.png\]/u);
    assert.ok(result.endsWith(FOOTER));
  }
});

test("a block goes at the end of the Evidence section, before the next heading", () => {
  const result = withReviewScreenshotsBlock(
    body("- **After:** tests pass"),
    shots(),
  );
  const evidence = result.indexOf("## Evidence");
  assert.ok(result.indexOf("tests pass") < result.indexOf(START));
  assert.ok(result.indexOf(END) < result.indexOf("## Merge Danger"));
  assert.ok(evidence < result.indexOf(START));
  assert.ok(result.endsWith(FOOTER));
});

test("a block stops at the footer when Evidence is the last section", () => {
  const text = `## Summary\nS\n\n## Evidence\nE\n\n${FOOTER}`;
  const result = withReviewScreenshotsBlock(text, shots());
  assert.ok(result.indexOf(END) < result.indexOf("<!-- software-factory-run:"));
  assert.ok(result.endsWith(FOOTER));
});

test("Evidence is added just above the footer when absent", () => {
  const text = `## Summary\nS\n\n${FOOTER}`;
  const result = withReviewScreenshotsBlock(text, shots());
  assert.match(
    result,
    /^## Summary\nS\n\n## Evidence\n\n<!-- software-factory:review-screenshots -->/u,
  );
  assert.ok(result.endsWith(`${END}\n\n${FOOTER}`));
});

test("a body with no footer gets a valid block", () => {
  const result = withReviewScreenshotsBlock("## Summary\nS", shots());
  assert.equal(blocks(result), 1);
  assert.ok(result.includes(END));
});

test("an existing block is replaced in place and the rest is byte-identical", () => {
  const first = withReviewScreenshotsBlock(body(PLACEHOLDER), shots());
  const second = withReviewScreenshotsBlock(
    first,
    shots({
      runId: "run-2",
      images: [{ name: "new.png", url: "https://x/n" }],
    }),
  );
  assert.equal(blocks(second), 1);
  assert.doesNotMatch(second, /home\.png/u);
  assert.match(second, /run-2/u);
  const strip = (text: string) =>
    text.slice(0, text.indexOf(START)) +
    text.slice(text.indexOf(END) + END.length);
  assert.equal(strip(second), strip(first));
});

test("the result is idempotent", () => {
  for (const text of [
    body(PLACEHOLDER),
    body("E"),
    `## Summary\nS\n\n${FOOTER}`,
  ]) {
    const once = withReviewScreenshotsBlock(text, shots());
    assert.equal(withReviewScreenshotsBlock(once, shots()), once);
  }
});

test("CRLF bodies stay CRLF and other text is untouched", () => {
  const text = body(PLACEHOLDER).replaceAll("\n", "\r\n");
  const result = withReviewScreenshotsBlock(text, shots());
  assert.doesNotMatch(result, /[^\r]\n/u);
  assert.ok(result.endsWith(FOOTER.replaceAll("\n", "\r\n")));
  assert.ok(result.startsWith("## Summary\r\nS\r\n\r\n## Evidence\r\n"));
});

test("an unclosed start marker counts as absent", () => {
  const text = body(`${START}\nhuman text`);
  const result = withReviewScreenshotsBlock(text, shots());
  assert.ok(result.includes("human text"));
  assert.equal(blocks(result), 2);
  assert.ok(result.includes(END));
});

test("an unclosed start marker before a complete pair leaves the text between them", () => {
  const text = body(`${START}\nhuman text\n\n${START}\nold\n${END}`);
  const result = withReviewScreenshotsBlock(text, shots());
  assert.ok(
    result.includes(`${START}\nhuman text\n\n${START}\nScreenshots taken`),
  );
  assert.ok(!result.includes("old"));
  assert.ok(result.endsWith(FOOTER));
});

test("markers and headings inside a code fence are ignored", () => {
  const fenced = `\`\`\`\n${START}\nold\n${END}\n## Evidence\n\`\`\``;
  const text = `## Summary\n${fenced}\n\n${FOOTER}`;
  const result = withReviewScreenshotsBlock(text, shots());
  assert.ok(result.includes(`${fenced}\n`));
  assert.match(
    result,
    /\n## Evidence\n\n<!-- software-factory:review-screenshots -->[\s\S]*home\.png/u,
  );
  assert.ok(result.indexOf(START, result.indexOf("```\n\n")) > 0);
  assert.ok(result.includes("old"));
});

test("only the first of several complete pairs is replaced", () => {
  const pair = (word: string) => `${START}\n${word}\n${END}`;
  const text = body(`${pair("one")}\n\n${pair("two")}`);
  const result = withReviewScreenshotsBlock(text, shots());
  assert.doesNotMatch(result, /\none\n/u);
  assert.match(result, /\ntwo\n/u);
  assert.equal(blocks(result), 2);
});

test("the caption names the code commit and run, and the stale head", () => {
  const fresh = withReviewScreenshotsBlock(body("E"), shots());
  assert.match(fresh, /aaaaaaa/u);
  assert.match(fresh, /run-1/u);
  assert.doesNotMatch(fresh, /head is now/iu);
  const stale = withReviewScreenshotsBlock(body("E"), shots({ head: HEAD }));
  assert.match(stale, /head is now `bbbbbbb`/iu);
});

test("the caption states an isolated render and a stated gap", () => {
  const isolated = withReviewScreenshotsBlock(
    body("E"),
    shots({ evidence: { rung: "isolated-render" } }),
  );
  assert.match(isolated, /isolated render/iu);
  const gap = withReviewScreenshotsBlock(
    body("E"),
    shots({
      evidence: { rung: "stated-gap", reason: "no empty-state fixture <!-- x" },
    }),
  );
  assert.match(gap, /gap/iu);
  assert.match(gap, /no empty-state fixture/u);
  assert.equal(blocks(gap), 1);
});

test("a review that publishes nothing keeps the images and updates the caption", () => {
  const first = withReviewScreenshotsBlock(body(PLACEHOLDER), shots());
  const result = withReviewScreenshotsBlock(
    first,
    shots({ images: [], head: HEAD }),
  );
  assert.match(result, /home\.png/u);
  assert.match(result, /run-1/u);
  assert.match(result, /no new screenshots/iu);
  assert.match(result, /bbbbbbb/u);
  assert.equal(blocks(result), 1);
  // And without an existing block there is nothing to update.
  const text = body("E");
  assert.equal(withReviewScreenshotsBlock(text, shots({ images: [] })), text);
});

test("a review that publishes nothing puts a previous block back into a rebuilt body, with the caption updated", () => {
  const first = withReviewScreenshotsBlock(body(PLACEHOLDER), shots());
  const previousBlock = existingReviewScreenshotsBlock(first);
  assert.ok(previousBlock?.startsWith(START) && previousBlock.endsWith(END));
  const result = withReviewScreenshotsBlock(body(PLACEHOLDER), {
    ...shots({ images: [], head: HEAD }),
    previousBlock,
  });
  assert.doesNotMatch(result, /pending review/u);
  assert.equal(blocks(result), 1);
  assert.match(result, /home\.png/u);
  assert.match(result, /published no new screenshots; the head is now/u);
  assert.ok(result.endsWith(FOOTER));
  // Without a previous block there is nothing to put back.
  assert.equal(
    withReviewScreenshotsBlock(body(PLACEHOLDER), shots({ images: [] })),
    body(PLACEHOLDER),
  );
});

test("an Evidence heading below the footer is not used: the block stays above the Run marker", () => {
  const text = `## Summary\nS\n\n${FOOTER}\n## Evidence\n\nlate note\n`;
  const result = withReviewScreenshotsBlock(text, shots());
  assert.ok(result.indexOf(START) < result.indexOf("software-factory-run:"));
  assert.ok(result.endsWith(`${FOOTER}\n## Evidence\n\nlate note\n`));
});

const img = (name: string) => ({ name, url: `https://x/${name}?raw=true` });

test("a before image sits beside the after image it pairs with, in a Before column", () => {
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({
      images: [
        img("after--home--390.png"),
        img("before--home--390.png"),
        img("after--new-page--390.png"),
      ],
    }),
  );
  assert.match(result, /\| Screenshot \| Before \| After \|/u);
  assert.match(
    result,
    /\| `after--home--390\.png` \| !\[before--home--390\.png\]\(https:\/\/x\/before--home--390\.png\?raw=true\) \| !\[after--home--390\.png\]\(https:\/\/x\/after--home--390\.png\?raw=true\) \|/u,
  );
  // A new route has no before, and no reason line says why.
  assert.match(
    result,
    /\| `after--new-page--390\.png` \| {3}\| !\[after--new-page--390\.png\]/u,
  );
  assert.equal(result.split("before--home--390.png").length - 1, 2);
  assert.doesNotMatch(result, /Before:/u);
});

test("a before image pairs with a bare-named after image too", () => {
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({ images: [img("home--390.png"), img("before--home--390.png")] }),
  );
  assert.match(
    result,
    /\| `home--390\.png` \| !\[before--home--390\.png\][^|]*\| !\[home--390\.png\]/u,
  );
  assert.equal(result.match(/^\| `/gmu)?.length, 1);
});

test("a review with no before image keeps the After-only table", () => {
  const result = withReviewScreenshotsBlock(body(PLACEHOLDER), shots());
  assert.match(result, /\| Screenshot \| After \|/u);
  assert.doesNotMatch(result, /Before/u);
});

test("the caption states a reason from the fixed set", () => {
  for (const reason of Object.keys(BEFORE_REASONS) as BeforeReason[]) {
    const result = withReviewScreenshotsBlock(
      body(PLACEHOLDER),
      shots({ beforeNote: beforeNoteFor(reason) }),
    );
    const caption = result.split("\n").filter((line) => /^Before:/u.test(line));
    assert.deepEqual(caption, [`Before: not shown, ${beforeNoteFor(reason)}`]);
  }
});

test("a reason outside the fixed set, such as raw server output, never reaches the caption", () => {
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({
      beforeNote: `the base could not be served (Error: listen EADDRINUSE :::5173 at /home/factory/secret)\n<!-- software-factory:review-screenshots -->`,
    }),
  );
  assert.doesNotMatch(result, /^Before:/mu);
  assert.doesNotMatch(result, /EADDRINUSE/u);
  assert.equal(blocks(result), 1);
});

const rowsOf = (text: string) => text.match(/^\| `[^\n]*$/gmu) ?? [];

test("before--ready--390 and after--ready-390 share one row; other states or widths do not pair", () => {
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({
      images: [
        img("before--ready--390.png"),
        img("after--ready-390.png"),
        img("before--busy--390.png"),
        img("after--ready-1280.png"),
      ],
    }),
  );
  const rows = rowsOf(result);
  assert.equal(rows.length, 3);
  assert.ok(
    rows.some(
      (row) =>
        row.includes("![before--ready--390.png]") &&
        row.includes("![after--ready-390.png]"),
    ),
  );
  assert.ok(
    rows.every(
      (row) =>
        (row.match(/!\[/gu) ?? []).length === 1 || row.includes("ready-390"),
    ),
  );
});

test("phone-width rows come before other rows, otherwise in order", () => {
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({
      images: [
        img("a--1280.png"),
        img("b--390.png"),
        img("c--768.png"),
        img("d--390.png"),
      ],
    }),
  );
  assert.deepEqual(
    rowsOf(result).map((row) => /`([^`]*)`/u.exec(row)![1]),
    ["b--390.png", "d--390.png", "a--1280.png", "c--768.png"],
  );
});

test("more than 3 rows fold the rest in one details; 3 or fewer do not", () => {
  const many = ["a", "b", "c", "d", "e"].map((n) => img(`${n}--390.png`));
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({ images: many }),
  );
  assert.equal(result.split("<details>").length - 1, 1);
  assert.equal(result.split("</details>").length - 1, 1);
  const at = result.indexOf("<details>");
  assert.equal(rowsOf(result.slice(0, at)).length, 3);
  assert.equal(rowsOf(result.slice(at)).length, 2);
  assert.ok(result.indexOf("</details>") < result.indexOf(END));
  const three = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({ images: many.slice(0, 3) }),
  );
  assert.doesNotMatch(three, /<details>/u);
});

test("replacing a folded block and moving its head keep it intact, once", () => {
  const many = ["a", "b", "c", "d", "e"].map((n) => img(`${n}--390.png`));
  const first = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({ images: many }),
  );
  const second = withReviewScreenshotsBlock(first, shots({ images: many }));
  assert.equal(second, first);
  const moved = withReviewScreenshotsBlock(
    first,
    shots({ images: [], head: HEAD }),
  );
  assert.equal(blocks(moved), 1);
  assert.equal(moved.split("<details>").length - 1, 1);
  assert.equal(rowsOf(moved).length, 5);
  assert.match(moved, /The head is now|published no new screenshots/u);
});

test("a state name containing 390 does not make a wider row a phone row", () => {
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({
      images: [
        img("after--a--1280.png"),
        img("after--card-390-items--1280.png"),
        img("after--b--390.png"),
      ],
    }),
  );
  assert.deepEqual(
    rowsOf(result).map((row) => /`([^`]*)`/u.exec(row)![1]),
    [
      "after--b--390.png",
      "after--a--1280.png",
      "after--card-390-items--1280.png",
    ],
  );
});

test("the fold summary counts the images folded, not the rows", () => {
  const images = ["a", "b", "c", "d"].flatMap((n) => [
    img(`before--${n}--390.png`),
    img(`after--${n}--390.png`),
  ]);
  const result = withReviewScreenshotsBlock(
    body(PLACEHOLDER),
    shots({ images }),
  );
  assert.match(result, /<summary>2 more screenshots<\/summary>/u);
});
