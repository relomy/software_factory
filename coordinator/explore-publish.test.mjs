// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { main } from "./cli.mjs";
import { exploreFixture } from "./fixtures/explore.mjs";

function publishArgs(f, state) {
  return [
    "explore",
    "publish",
    "--repo",
    f.args[2],
    "--issue",
    "9",
    "--run-id",
    state.runId,
    "--state-dir",
    join(f.args[2], "state"),
  ];
}

test("operator retries a retained report without another investigation or execution credentials", async (t) => {
  const f = await exploreFixture(t);
  const create = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("GitHub unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  f.github.createComment = create;
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
  const retried = await f.saved();
  assert.equal(f.tasks.length, 1);
  assert.equal(f.published[0], saved.report);
  assert.equal(retried.runId, saved.runId);
  assert.deepEqual(retried.writerIdentity, saved.writerIdentity);
  assert.equal(retried.terminationReason, "normal");
  assert.equal(retried.investigationOutcome, "complete");
  assert.equal(retried.publication.status, "published");
});

test("legacy publication needs no model identity and explicit conflicting overrides preserve the saved report", async (t) => {
  const f = await exploreFixture(t);
  await main(f.args, f.dependencies);
  const saved = await f.saved();
  delete saved.executionConfig;
  const path = join(f.args[2], "state", `${saved.runId}.json`);
  await writeFile(path, JSON.stringify(saved));
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
  assert.equal(f.tasks.length, 1);
  saved.executionConfig = {
    runner: "sandcastle",
    modelSelection: { provider: "codex", model: "old-alias" },
  };
  await writeFile(path, JSON.stringify(saved));
  await assert.rejects(
    main([...publishArgs(f, saved), "--model", "replacement"], f.dependencies),
    /Conflicting --model/
  );
  assert.deepEqual(await f.saved(), saved);
  assert.equal(f.tasks.length, 1);
});

test("saved publication retry cannot write to an unvalidated issue target", async (t) => {
  const f = await exploreFixture(t);
  const create = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("Unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  f.github.createComment = create;
  f.github.getIssue = async () => ({
    number: 9,
    title: "PR",
    body: null,
    pull_request: {},
  });
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
  assert.equal(f.published.length, 0);
  assert.equal(f.tasks.length, 1);
  assert.equal((await f.saved()).publication.status, "failed");
});

test("retry fails closed on unreadable discussion, duplicate markers and removed comments", async (t) => {
  for (const mode of [
    "unreadable",
    "duplicate",
    "removed",
    "ambiguous-edited",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await t.test(mode, async (subtest) => {
      const f = await exploreFixture(subtest);
      const create = f.github.createComment;
      if (mode === "ambiguous-edited")
        f.github.createComment = async (...args) => {
          await create(...args);
          return {};
        };
      await main(f.args, f.dependencies);
      const saved = await f.saved();
      f.github.createComment = create;
      if (mode === "unreadable")
        f.github.listComments = async () => {
          throw new Error("Cannot load page 2");
        };
      if (mode === "duplicate")
        f.comments.push({ ...f.comments.at(-1), id: 202 });
      if (mode === "removed") f.comments.pop();
      if (mode === "ambiguous-edited") f.comments.at(-1).body += "\nHuman edit";
      assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
      assert.equal(
        (await f.saved()).publication.status,
        mode === "unreadable" ? "failed" : "conflict"
      );
      assert.equal(f.published.length, 1);
      assert.equal(f.tasks.length, 1);
    });
  }
});

test("a retry reconciles accepted but unconfirmed writes using the retained identity", async (t) => {
  const f = await exploreFixture(t);
  const create = f.github.createComment;
  f.github.createComment = async (...args) => {
    await create(...args);
    return {};
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  f.github.identity = { mode: "gh-fallback", login: "reader" };
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 0);
  assert.deepEqual((await f.saved()).writerIdentity, saved.writerIdentity);
  assert.equal(f.published.length, 1);
});

test("publication timeout retains exclusion even after a late accepted write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  f.github.createComment = async () => {
    throw new Error("Unavailable");
  };
  assert.equal(await main(f.args, f.dependencies), 1);
  const saved = await f.saved();
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let accept;
  f.github.createComment = async (_issue, body) => {
    entered();
    return new Promise((resolve) => {
      accept = () => {
        f.comments.push({ id: 501, body });
        resolve({ id: 501 });
      };
    });
  };
  const running = main(publishArgs(f, saved), f.dependencies);
  await started;
  t.mock.timers.tick(30_000);
  assert.equal(await running, 1);
  assert.equal((await f.saved()).publication.status, "failed");
  accept();
  await assert.rejects(
    main(publishArgs(f, saved), f.dependencies),
    /single-active-task lease/
  );
  assert.match((await f.saved()).cleanupError, /termination is unconfirmed/);
  assert.equal(f.tasks.length, 1);
});

test("publishing a deadline partial preserves the deadline and nonzero exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await exploreFixture(t);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  f.dependencies.createPhaseRunner = async () => ({
    run() {
      entered();
      return new Promise(() => {});
    },
  });
  const create = f.github.createComment;
  f.github.createComment = async () => {
    throw new Error("Unavailable");
  };
  const running = main(f.args, f.dependencies);
  await started;
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await running, 1);
  const saved = await f.saved();
  f.github.createComment = create;
  assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
  const retried = await f.saved();
  assert.equal(retried.publication.status, "published");
  assert.equal(retried.terminationReason, "deadline");
  assert.equal(retried.investigationOutcome, null);
  assert.equal(retried.report, saved.report);
});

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
        join(f.args[2], "state", `${saved.runId}.json`),
        JSON.stringify(damaged)
      );
      f.dependencies.createExploreGithub = async () => {
        assert.fail("No GitHub access expected");
      };
      await assert.rejects(
        main(publishArgs(f, saved), f.dependencies),
        /no usable report, publication status or writer identity/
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
    /Uncertain transport failure/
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
      const comment = f.comments.at(-1);
      comment.body = removeMarker
        ? "Human replacement"
        : `${comment.body}\nHuman correction`;
      assert.equal(await main(publishArgs(f, saved), f.dependencies), 1);
      const conflicted = await f.saved();
      assert.equal(conflicted.publication.status, "conflict");
      assert.match(conflicted.publication.error, /edited|changed/);
      assert.equal(
        conflicted.publication.comment.id,
        saved.publication.comment.id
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
