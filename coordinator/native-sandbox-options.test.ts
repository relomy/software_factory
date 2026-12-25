// Which sandboxes are given the run's inputs folder, and that it is mounted read-only.
import assert from "node:assert/strict";
import test from "node:test";
import {
  inputsDirectoryForScope,
  nativeSandboxOptions,
} from "./native-sandbox-options.ts";

const images = {
  directory: "/state/inputs/review-7-abcdef12",
  images: [{ path: "/x/image-1.png", alt: "Home", place: "line 1" }],
  failures: [],
};

test("every sandbox but the checks sandbox, the review sandbox included, is given the inputs folder", () => {
  for (const scope of ["model", "review", "review-base"])
    assert.equal(inputsDirectoryForScope(scope, images), images.directory);
  assert.equal(inputsDirectoryForScope("checks", images), undefined);
});

test("no image file, no inputs folder", () => {
  assert.equal(inputsDirectoryForScope("review", undefined), undefined);
  assert.equal(
    inputsDirectoryForScope("review", { ...images, images: [] }),
    undefined,
  );
});

test("the inputs folder is mounted read-only", () => {
  const { mounts } = nativeSandboxOptions({
    cacheDirectory: "/state/cache",
    runtimeDirectory: "/state/runtime",
    inputsDirectory: images.directory,
  });
  const mount = mounts.find(({ hostPath }) => hostPath === images.directory);
  assert.equal(mount?.readonly, true);
  assert.equal(mount?.sandboxPath, images.directory);
});
