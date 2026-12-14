import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saveRecordAtomically } from "./save-record.ts";

async function withDirectory(
  body: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "factory-save-record-"));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a record is replaced whole, owner-only, with no temporary file left behind", () =>
  withDirectory(async (directory) => {
    const path = join(directory, "task.json");
    await writeFile(path, "old\n");
    await saveRecordAtomically(path, "new\n");
    assert.equal(await readFile(path, "utf8"), "new\n");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(directory), ["task.json"]);
  }));

test("a failed save leaves the previous destination intact and removes its temporary file", () =>
  withDirectory(async (directory) => {
    // A non-empty directory in place of the record makes the final rename fail.
    const path = join(directory, "task.json");
    await mkdir(path);
    await writeFile(join(path, "keep"), "x");
    await assert.rejects(saveRecordAtomically(path, "new\n"));
    assert.deepEqual(await readdir(path), ["keep"]);
    assert.deepEqual(await readdir(directory), ["task.json"]);
  }));
