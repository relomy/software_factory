// The rule for which screenshots are a complete retake and when one is owed.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  completesRetake,
  MAX_SCREENSHOTS,
  requiredNames,
  retainSets,
  retakeOwed,
} from "./browser-review-runner.ts";

const set = {
  directory: "/shots",
  commit: "a".repeat(40),
  names: [
    "after--nfl--390.png",
    "after--nfl--1440.png",
    "before--nfl--390.png",
  ],
};

test("a retake with every after name is complete, extra screenshots included", () => {
  assert.equal(
    completesRetake(requiredNames(set), [
      "after--nfl--1440.png",
      "after--nfl--390.png",
      "after--extra--390.png",
    ]),
    true,
  );
});

test("the before screenshots are not required of a retake", () => {
  assert.deepEqual(requiredNames(set), [
    "after--nfl--390.png",
    "after--nfl--1440.png",
  ]);
});

test("a retake with the same number of screenshots under different names is partial", () => {
  assert.equal(
    completesRetake(requiredNames(set), [
      "after--nfl--390.png",
      "after--mlb--1440.png",
    ]),
    false,
  );
});

test("a set with no after screenshot has nothing to retake", () => {
  assert.equal(
    completesRetake(requiredNames({ ...set, names: ["before--a.png"] }), []),
    false,
  );
});

test("a retake is owed only when a changed path is under a UI path", () => {
  assert.equal(retakeOwed(["web/src/"], ["web/src/NflView.tsx"]), true);
  assert.equal(retakeOwed(["web/src/"], ["docs/a.md", "api/x.ts"]), false);
  assert.equal(retakeOwed(["web/src/"], []), false);
});

test("the published set never holds more than the cap, carried-over before screenshots included", async () => {
  const root = await mkdtemp(join(tmpdir(), "retakes-"));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("png"),
  ]);
  const first = join(root, "first");
  const retake = join(root, "retake");
  await mkdir(first);
  await mkdir(retake);
  await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      Promise.all([
        writeFile(join(first, `before--s${index}--390.png`), png),
        writeFile(join(first, `after--s${index}--390.png`), png),
        writeFile(join(retake, `after--s${index}--390.png`), png),
        writeFile(join(retake, `extra-${index}.png`), png),
      ]),
    ),
  );
  const { retained } = await retainSets({
    directory: first,
    codeCommit: "a".repeat(40),
    retakes: [{ directory: retake, commit: "b".repeat(40), names: [] }],
    destination: join(root, "published"),
    stateDirectory: root,
  });
  assert.equal(retained.length, MAX_SCREENSHOTS);
  assert.equal(
    retained.filter(({ name }) => name.startsWith("after--")).length,
    6,
  );
});
