// The one `owner/repo` validator of the receiver and the onboarding command.
import assert from "node:assert/strict";
import test from "node:test";
import { isRepositoryName } from "./repository-name.ts";

test("accepts GitHub owner and repository names", () => {
  for (const name of ["relomy/served", "relomy/my.repo_1-x", "a-b/.github"])
    assert.equal(isRepositoryName(name), true, name);
});

test("refuses names that would leave the standard checkout or read as a flag", () => {
  for (const name of [
    "relomy/..",
    "relomy/.",
    "../x",
    "./x",
    "-relomy/served",
    "relomy-/served",
    "relomy/served/extra",
    "relomy",
    "",
  ])
    assert.equal(isRepositoryName(name), false, name);
});
