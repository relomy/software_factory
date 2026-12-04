import { test } from "node:test";
import assert from "node:assert/strict";
import { projectInstall } from "./project-install.ts";

test("the root project installs frozen with scripts off from its npm lockfile", () => {
  assert.deepEqual(projectInstall("."), {
    lockfile: "package-lock.json",
    command: "npm",
    args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
  });
});

test("an unknown project directory is refused rather than guessed", () => {
  assert.throws(() => projectInstall("elsewhere"), /elsewhere/);
});
