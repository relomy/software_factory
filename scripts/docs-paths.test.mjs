import assert from "node:assert/strict";
import test from "node:test";
import { scanMarkdown } from "./docs-paths.mjs";

const files = new Set([
  "coordinator/cli.mjs",
  "scripts/docs-paths.mjs",
  "docs/ci.md",
]);

test("reports missing repo paths in prose and fenced code with line numbers", () => {
  const hits = scanMarkdown(
    "guide.md",
    "See `coordinator/no-such-file.mjs`.\n\n```sh\ncoordinator/no-such-file.mjs\n```",
    files
  );
  assert.deepEqual(
    hits.map(({ line, path, context }) => ({ line, path, context })),
    [
      { line: 1, path: "coordinator/no-such-file.mjs", context: "prose" },
      { line: 4, path: "coordinator/no-such-file.mjs", context: "fenced" },
    ]
  );
});

test("accepts placeholders, matching globs and ignored lines", () => {
  assert.deepEqual(
    scanMarkdown(
      "guide.md",
      "`coordinator/{name}.mjs` `scripts/*.mjs`\n<!-- docs-paths: ignore-next-line -->\n`docs/fictional.md`",
      files
    ),
    []
  );
});

test("ignores URLs and anchor-only Markdown links", () => {
  assert.deepEqual(
    scanMarkdown(
      "guide.md",
      "[web](https://example.test/coordinator/missing) [section](#anchor)",
      files
    ),
    []
  );
});

test("checks relative inline and reference-style Markdown links", () => {
  assert.deepEqual(
    scanMarkdown(
      "docs/guide.md",
      "[missing](../coordinator/no-file.mjs)\n[missing]: ../scripts/no-file.mjs",
      files
    ).map(({ line, path }) => ({ line, path })),
    [
      { line: 1, path: "../coordinator/no-file.mjs" },
      { line: 2, path: "../scripts/no-file.mjs" },
    ]
  );
});

test("keeps a fence open until a matching closing marker", () => {
  const hits = scanMarkdown(
    "guide.md",
    "````text\n```\ncoordinator/missing.mjs\n```` trailing\ncoordinator/also-missing.mjs\n````",
    files
  );
  assert.deepEqual(
    hits.map(({ line }) => line),
    [3, 5]
  );
});

test("accepts relative links to the repository root", () => {
  assert.deepEqual(scanMarkdown("docs/guide.md", "[root](..)", files), []);
});
