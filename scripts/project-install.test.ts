import { test } from "node:test";
import assert from "node:assert/strict";
import { projectInstall } from "./project-install.ts";

test("the root and coordinator projects install frozen with scripts off through pnpm", () => {
  for (const directory of [".", "coordinator"])
    assert.deepEqual(
      projectInstall(directory),
      {
        lockfile: "pnpm-lock.yaml",
        command: "pnpm",
        args: ["install", "--frozen-lockfile", "--ignore-scripts"],
      },
      directory,
    );
});

test("an unknown project directory is refused rather than guessed", () => {
  assert.throws(() => projectInstall("elsewhere"), /elsewhere/);
});
