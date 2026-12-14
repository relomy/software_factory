// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { main } from "./cli.ts";
import { exploreFixture, publishArgs } from "./explore-publish-fixtures.ts";

test("publish rejects wrong targets, missing reports and unsafe run paths before GitHub access", async (t) => {
  const f = await exploreFixture(t);
  assert.equal(await main(f.args, f.dependencies), 0);
  const saved = await f.saved();
  f.dependencies.createExploreGithub = async () => {
    assert.fail("No GitHub access expected");
  };
  const args = publishArgs(f, saved);
  args[args.indexOf("--issue") + 1] = "10";
  await assert.rejects(main(args, f.dependencies), /does not match/);
  args[args.indexOf("--run-id") + 1] = "../escape";
  await assert.rejects(main(args, f.dependencies), /requires --run-id/);
  assert.equal(f.tasks.length, 1);
});

test("retry requires a usable saved report, publication status and writer identity", async (t) => {
  for (const field of ["report", "publication", "writerIdentity"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(field, async (subtest) => {
      const f = await exploreFixture(subtest);
      await main(f.args, f.dependencies);
      const saved = await f.saved();
      const damaged = { ...saved, [field]: field === "report" ? "" : {} };
      await writeFile(
        join(f.args[2]!, "state", `${saved.runId}.json`),
        JSON.stringify(damaged),
      );
      f.dependencies.createExploreGithub = async () => {
        assert.fail("No GitHub access expected");
      };
      await assert.rejects(
        main(publishArgs(f, saved), f.dependencies),
        /no usable report, publication status or writer identity/,
      );
      assert.equal(f.tasks.length, 1);
      assert.equal(f.published.length, 1);
    });
  }
});

test("publication intent is durable before both the original write and a retry", async (t) => {
  const f = await exploreFixture(t);
  let attempts = 0;
  f.github.createComment = async () => {
    attempts++;
    const state = await f.saved();
    assert.equal(state.publication.status, "publishing");
    assert.equal(state.publication.attempts, attempts);
    assert.deepEqual(state.writerIdentity, f.github.identity);
    throw new Error("Uncertain transport failure");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  assert.equal(saved.publication.attempts, 1);
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
  assert.equal((await f.saved()).publication.attempts, 2);
  assert.match(
    (await f.saved()).publication.error,
    /Uncertain transport failure/,
  );
});

test("a retry retains writer identity and refuses a new write using a different writer", async (t) => {
  const f = await exploreFixture(t);
  const create = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("Unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  f.github.createComment = create;
  f.github.identity = { mode: "explicit-credential", login: "other-writer" };
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
  assert.equal(f.published.length, 0);
  assert.deepEqual((await f.saved()).writerIdentity, saved.writerIdentity);
  assert.match((await f.saved()).publication.error, /writer identity/i);
  f.github.identity = saved.writerIdentity;
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
  assert.equal(f.published.length, 1);
});

test("edited published comments conflict even if their marker was removed, while independent runs publish", async (t) => {
  for (const removeMarker of [false, true]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(String(removeMarker), async (subtest) => {
      const f = await exploreFixture(subtest);
      assert.equal(await main(f.args, f.dependencies), 0);
      const saved = await f.saved();
      const comment = f.comments.at(-1)!;
      comment.body = removeMarker
        ? "Human replacement"
        : `${comment.body}\nHuman correction`;
      assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
      const conflicted = await f.saved();
      assert.equal(conflicted.publication.status, "conflict");
      assert.match(conflicted.publication.error, /edited|changed/);
      assert.equal(
        conflicted.publication.comment.id,
        saved.publication.comment.id,
      );
      assert.equal(f.published.length, 1);
      assert.equal(await main(f.args, f.dependencies), 0);
      assert.equal(f.published.length, 2);
      assert.equal(f.tasks.length, 2);
    });
  }
});

test("ambiguous accepted publication is reconciled by run marker and repeated retries create no duplicates", async (t) => {
  const f = await exploreFixture(t);
  const create = f.github.createComment;
  f.github.createComment = async (...args) => {
    await create(...args);
    throw new Error("Connection lost after acceptance");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  f.github.createComment = create;
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
  assert.equal(f.published.length, 1);
  assert.equal(f.tasks.length, 1);
  const reconciled = await f.saved();
  assert.equal(reconciled.publication.status, "published");
  assert.equal(reconciled.publication.comment.id, 101);
});
