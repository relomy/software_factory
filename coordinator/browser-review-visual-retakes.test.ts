// The rule for which screenshots are a complete retake and when one is owed.
import assert from "node:assert/strict";
import test from "node:test";
import {
  completesRetake,
  requiredNames,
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
