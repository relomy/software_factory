import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { copyHookFixtureFiles } from "./hook-fixture-source.ts";

const repositoryRoot = join(import.meta.dirname, "..");

// lint-staged runs plain `oxfmt`, which finds the shared settings only through this config.
test("the hook fixture carries oxfmt.config.mts, so its commits are formatted with the shared settings", async () => {
  const source = await mkdtemp(join(tmpdir(), "factory-hook-fixture-"));
  try {
    await copyHookFixtureFiles(repositoryRoot, source);
    assert.equal(
      await readFile(join(source, "oxfmt.config.mts"), "utf8"),
      await readFile(join(repositoryRoot, "oxfmt.config.mts"), "utf8"),
    );
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
