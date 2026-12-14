import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, scanMarkdown } from "./docs-paths.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

const files = new Set([
  "coordinator/cli.ts",
  "scripts/docs-paths.mjs",
  "docs/ci.md",
  ".github/workflows/ci.yml",
]);

test("reports missing repo paths in prose and fenced code with line numbers", () => {
  const hits = scanMarkdown(
    "guide.md",
    "See `coordinator/no-such-file.mjs`.\n\n```sh\ncoordinator/no-such-file.mjs\n```",
    files,
  );
  assert.deepEqual(
    hits.map(({ line, path, context }) => ({ line, path, context })),
    [
      { line: 1, path: "coordinator/no-such-file.mjs", context: "prose" },
      { line: 4, path: "coordinator/no-such-file.mjs", context: "fenced" },
    ],
  );
});

test("accepts placeholders, matching globs and ignored lines", () => {
  assert.deepEqual(
    scanMarkdown(
      "guide.md",
      "`coordinator/{name}.mjs` `coordinator/<name>.mjs` `coordinator/$name.mjs` `coordinator/….mjs` `scripts/*.mjs`\n<!-- docs-paths: ignore-next-line -->\n`docs/fictional.md`",
      files,
    ),
    [],
  );
});

test("ignores URLs and anchor-only Markdown links", () => {
  assert.deepEqual(
    scanMarkdown(
      "guide.md",
      "[web](https://example.test/coordinator/missing) [section](#anchor)",
      files,
    ),
    [],
  );
});

test("checks relative inline and reference-style Markdown links", () => {
  assert.deepEqual(
    scanMarkdown(
      "docs/guide.md",
      "[missing](../coordinator/no-file.mjs)\n[missing]: ../scripts/no-file.mjs",
      files,
    ).map(({ line, path }) => ({ line, path })),
    [
      { line: 1, path: "../coordinator/no-file.mjs" },
      { line: 2, path: "../scripts/no-file.mjs" },
    ],
  );
});

test("keeps a fence open until a matching closing marker", () => {
  const hits = scanMarkdown(
    "guide.md",
    "````text\n```\ncoordinator/missing.mjs\n```` trailing\ncoordinator/also-missing.mjs\n````",
    files,
  );
  assert.deepEqual(
    hits.map(({ line }) => line),
    [3, 5],
  );
});

test("accepts relative links to the repository root", () => {
  assert.deepEqual(scanMarkdown("docs/guide.md", "[root](..)", files), []);
});

test("checks dot directories in prose, spans and fences", () => {
  const hits = scanMarkdown(
    "guide.md",
    "See .github/workflows/gone.yml\n`.github/workflows/gone.yml`\n```\n.github/workflows/gone.yml\n```",
    files,
  );
  assert.deepEqual(
    hits.map(({ line }) => line),
    [1, 2, 4],
  );
});

test("accepts location suffixes and checks quoted and multi-word tokens", () => {
  const hits = scanMarkdown(
    "guide.md",
    "`coordinator/cli.ts:12:3` `coordinator/cli.ts#L3-L5` `rm coordinator/gone.mjs`\n```json\n\"coordinator/gone.mjs\" 'coordinator/absent.mjs'\n```",
    files,
  );
  assert.deepEqual(
    hits.map(({ path }) => path),
    ["coordinator/gone.mjs", "coordinator/gone.mjs", "coordinator/absent.mjs"],
  );
});

test("main reports missing paths and returns an exit code", () => {
  const root = mkdtempSync(join(tmpdir(), "docs-paths-"));
  try {
    createScratchRepo(root);
    writeFileSync(join(root, "guide.md"), "`docs/missing.md`\n");
    execFileSync("git", ["add", "guide.md"], { cwd: root });
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "real.md"), "");
    execFileSync("git", ["add", "docs/real.md"], { cwd: root });
    const errors: string[] = [];
    assert.equal(main({ root, error: (message) => errors.push(message) }), 1);
    assert.deepEqual(errors, ["guide.md:1: missing path docs/missing.md"]);
    writeFileSync(join(root, "guide.md"), "`docs/real.md`\n");
    assert.equal(main({ root, error: (message) => errors.push(message) }), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
