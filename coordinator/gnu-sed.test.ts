import assert from "node:assert/strict";
import test from "node:test";
import { GNU_SED_DIRECTORY, gnuSedDirectory } from "./gnu-sed.ts";

test("the gnubin directory is returned when it exists, with nothing logged", () => {
  const lines: string[] = [];
  assert.equal(
    gnuSedDirectory({ exists: () => true, log: (line) => lines.push(line) }),
    GNU_SED_DIRECTORY,
  );
  assert.deepEqual(lines, []);
});

test("a missing directory is left off PATH and one line says gnu-sed is missing", () => {
  const lines: string[] = [];
  assert.equal(
    gnuSedDirectory({ exists: () => false, log: (line) => lines.push(line) }),
    undefined,
  );
  assert.equal(lines.length, 1);
  assert.match(lines.join(), /GNU sed is not installed.*brew install gnu-sed/u);
});
