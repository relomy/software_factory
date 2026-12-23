import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saveRecordAtomicallySync } from "./save-record.ts";

async function withDirectory(body: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "factory-sync-save-"));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a synchronous save replaces the record whole, owner-only, leaving no temporary file", () =>
  withDirectory(async (directory) => {
    const path = join(directory, "explore-1.json");
    await writeFile(path, "old\n");
    saveRecordAtomicallySync(path, "new\n");
    assert.equal(await readFile(path, "utf8"), "new\n");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ["explore-1.json"]);
  }));

test("a failed synchronous save leaves the previous record and no temporary file", () =>
  withDirectory(async (directory) => {
    const path = join(directory, "explore-1.json");
    await mkdir(path);
    await writeFile(join(path, "keep"), "x");
    assert.throws(() => saveRecordAtomicallySync(path, "new\n"));
    assert.deepEqual(await readdir(path), ["keep"]);
    assert.deepEqual(await readdir(directory), ["explore-1.json"]);
  }));
