import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withStateDirectory } from "./review-replay-cli.ts";
import { parseReplayArguments, replayReport } from "./review-replay.ts";

const needed = ["--out", "o.json", "--provider", "claude", "--model", "m"];

test("replay arguments take an optional --keep-state directory", () => {
  assert.equal(parseReplayArguments(needed).keepState, null);
  assert.equal(
    parseReplayArguments([...needed, "--keep-state", "/k"]).keepState,
    "/k",
  );
});

test("with a keep-state directory, a replay's state directory survives at <dir>/<owner>-<repo>-<n>", async () => {
  const keep = mkdtempSync(join(tmpdir(), "keep-state-test-"));
  try {
    let seen = "";
    await withStateDirectory(
      { repository: "relomy/software_factory", number: 7 },
      keep,
      async (directory) => {
        seen = directory;
        assert.equal(existsSync(directory), true);
      },
    );
    assert.equal(seen, join(keep, "relomy-software_factory-7"));
    assert.equal(existsSync(seen), true);
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
});

test("a kept state directory is not reused: a second replay of the same pull request is refused", async () => {
  const keep = mkdtempSync(join(tmpdir(), "keep-state-test-"));
  try {
    const entry = { repository: "a/b", number: 1 };
    await withStateDirectory(entry, keep, async () => {});
    await assert.rejects(
      withStateDirectory(entry, keep, async () => {}),
      /already exists/,
    );
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
});

test("without a keep-state directory, a replay's state directory is temporary and removed afterwards", async () => {
  let seen = "";
  await withStateDirectory(
    { repository: "a/b", number: 1 },
    null,
    async (directory) => {
      seen = directory;
      assert.equal(existsSync(directory), true);
    },
  );
  assert.equal(seen.startsWith(tmpdir()), true);
  assert.equal(existsSync(seen), false);
});

test("the saved report does not record the kept state path", () => {
  const options = parseReplayArguments([
    ...needed,
    "--keep-state",
    "/kept/state-path",
  ]);
  const saved = replayReport({
    options,
    promptRevision: "abc123",
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [],
  });
  assert.equal(JSON.stringify(saved).includes("/kept/state-path"), false);
});
