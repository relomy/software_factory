import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFileBarrier, waitForFile } from "./file-barrier.ts";

async function withShared(body: (shared: string) => Promise<void>) {
  const shared = await mkdtemp(join(tmpdir(), "factory-file-barrier-"));
  try {
    await body(shared);
  } finally {
    await rm(shared, { recursive: true, force: true });
  }
}

test("a barrier announces itself with a reached file and continues once released", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["here"]),
    });
    const passed = barrier("here");
    await waitForFile(join(shared, "p1.here.reached"));
    assert.equal(
      await readFile(join(shared, "p1.here.reached"), "utf8"),
      String(process.pid)
    );
    await writeFile(join(shared, "p1.here.release"), "");
    await passed;
  }));

test("a point that is not named is never a barrier", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["other"]),
      timeoutMs: 50,
    });
    await barrier("here");
    await assert.rejects(readFile(join(shared, "p1.here.reached")), {
      code: "ENOENT",
    });
  }));

test("a barrier that is never released fails after its timeout instead of hanging", () =>
  withShared(async (shared) => {
    const barrier = createFileBarrier({
      shared,
      name: "p1",
      points: new Set(["here"]),
      timeoutMs: 50,
    });
    await assert.rejects(
      barrier("here"),
      /50 ms waiting for .*p1\.here\.release/
    );
  }));

test("waiting for a file that never appears fails after its timeout", () =>
  withShared(async (shared) => {
    await assert.rejects(
      waitForFile(join(shared, "never"), { timeoutMs: 50 }),
      /50 ms waiting for .*never/
    );
  }));
