/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// What `prune` reads a checkout with: nothing the checkout configures runs, with or without `--clean-checkouts` and
// during a dry run, and a git call that does not answer is given up on. Fixture repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  clock,
  file,
  FLAG,
  oldRun,
  withFlag,
  write,
} from "./prune-checkouts-fixture.ts";
import { exists, prune, withPruneState } from "./prune-fixture.ts";
import type { RunFixture } from "./prune-fixture.ts";

const EVERY_PRUNE = [[], ["--dry-run"], [FLAG, "--dry-run"], [FLAG]];

// A command that leaves a file behind if anything runs it.
const sentinel = (path: string) => `touch '${path}'; cat`;

// A filter for every file of `repository`, under a name that `git -c filter.<name>.clean=` cannot override, and a file
// whose stat differs from the index, so that `git status` reads it through the filter.
async function configureFilter(
  repository: string,
  ran: string,
  tracked: string,
) {
  git(repository, "config", "filter.a=b.clean", sentinel(ran));
  git(repository, "config", "filter.a=b.smudge", sentinel(ran));
  await mkdir(join(repository, ".git", "info"), { recursive: true });
  await writeFile(
    join(repository, ".git", "info", "attributes"),
    "* filter=a=b\n",
  );
  const then = new Date("2020-01-01T00:00:00Z");
  await utimes(join(repository, tracked), then, then);
}

test("a filter named to break a -c override does not run", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    const ran = join(state.stateDirectory, "ran");
    await configureFilter(run.repository, ran, "src/app.ts");
    for (const args of EVERY_PRUNE) {
      const result = await prune(state, args, clock);
      assert.equal(
        await exists(ran),
        false,
        `${args.join(" ")}\n${result.text}`,
      );
    }
  });
});

test("a filter of a submodule in the checkout does not run", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    const ran = join(state.stateDirectory, "ran");
    await write(run, "lib/inner.txt", "i\n");
    const inner = file(run, "lib");
    git(inner, "init", "-q");
    git(inner, "add", "-A");
    git(inner, "commit", "-q", "-m", "inner");
    git(run.repository, "add", "lib");
    git(run.repository, "commit", "-q", "-m", "submodule");
    git(run.repository, "update-ref", "refs/heads/factory/t", "HEAD");
    await writeFile(
      run.recordPath,
      JSON.stringify(run.record).replaceAll(
        run.head,
        git(run.repository, "rev-parse", "HEAD"),
      ),
    );
    await configureFilter(inner, ran, "inner.txt");
    for (const args of EVERY_PRUNE) {
      await prune(state, args, clock);
      assert.equal(await exists(ran), false, args.join(" "));
    }
  });
});

test("the fsmonitor command of the checkout does not run", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    const ran = join(state.stateDirectory, "ran");
    git(run.repository, "config", "core.fsmonitor", sentinel(ran));
    for (const args of EVERY_PRUNE) {
      await prune(state, args, clock);
      assert.equal(await exists(ran), false, args.join(" "));
    }
  });
});

test("a missing object is not fetched from a remote the checkout names", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const ran = join(state.stateDirectory, "ran");
    const oid = git(run.repository, "rev-parse", "HEAD:src/app.ts");
    await unlink(file(run, `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`));
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", state.stateDirectory],
      ["remote.origin.uploadpack", `touch '${ran}'; false`],
    ] as const)
      git(run.repository, "config", key, value);
    const result = await withFlag(state);
    assert.equal(await exists(ran), false, result.text);
    assert.equal(await exists(file(run, "src/app.ts")), true);
  });
});

// Every git call of `repository` reads this include, and a fifo with no writer is never read to its end.
function hang(run: RunFixture) {
  const fifo = join(run.runDirectory, "fifo");
  execFileSync("mkfifo", [fifo]);
  git(run.repository, "config", "include.path", fifo);
}

test("a git call that does not answer is given up on, and the checkout stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    hang(run);
    const result = await withFlag(state, [], { gitTimeoutMs: 500 });
    assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.equal(await exists(file(run, "node_modules")), true);
    assert.match(result.text, /checkout kept: .*ETIMEDOUT/u);
  });
});
