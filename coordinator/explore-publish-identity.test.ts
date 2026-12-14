// The saved-report retry reads the saved writer identity through the saved parser: an unrecognised identity and `none`
// are refused before any GitHub call, and each writing mode republishes under the same identity. Fake GitHub.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { main } from "./cli.ts";
import type { ActiveWriterIdentity } from "./writer-session.ts";
import { exploreFixture, publishArgs } from "./explore-publish-fixtures.ts";

const REFUSED: [string, unknown][] = [
  ["an unknown mode string", { mode: "token-file", login: "operator" }],
  ["a non-string mode", { mode: 7, login: "operator" }],
  ["a missing mode", { login: "operator" }],
  ["a saved none", { mode: "none", login: null }],
];

for (const [name, writerIdentity] of REFUSED)
  test(`explore publish refuses ${name} before any GitHub call`, async (t) => {
    const f = await exploreFixture(t);
    assert.equal(await main(f.args, f.dependencies), 0);
    const saved = await f.saved();
    await writeFile(
      join(f.args[2]!, "state", `${saved.runId}.json`),
      JSON.stringify({ ...saved, writerIdentity }),
    );
    f.dependencies.createExploreGithub = async () => {
      assert.fail("No GitHub access expected");
    };
    await assert.rejects(
      main(publishArgs(f, saved), f.dependencies),
      /no usable report, publication status or writer identity/,
    );
    assert.equal(f.published.length, 1);
  });

const WRITING: [string, ActiveWriterIdentity][] = [
  ["github-app", { mode: "github-app", login: "factory[bot]" }],
  ["explicit-credential", { mode: "explicit-credential", login: "ci" }],
  ["gh-fallback", { mode: "gh-fallback", login: "operator" }],
];

for (const [name, identity] of WRITING)
  test(`explore publish republishes a ${name} report under the same identity`, async (t) => {
    const f = await exploreFixture(t);
    const create = f.github.createComment;
    f.github.createComment = async () => {
      throw new Error("GitHub unavailable");
    };
    f.github.identity = identity;
    assert.equal(await main(f.args, f.dependencies), 1);
    const saved = await f.saved();
    assert.deepEqual(saved.writerIdentity, identity);
    f.github.createComment = create;
    assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
    assert.deepEqual((await f.saved()).writerIdentity, identity);
    assert.equal(f.published.length, 1);
  });
