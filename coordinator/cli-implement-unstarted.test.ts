// A requested Implement run that fails before the engine starts it leaves `agent:needs-attention` on its issue: its
// request is consumed and nothing retries it. A refusal chose its own label, and a request that finds the lease held
// leaves the labels of the run that holds it.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "./cli.ts";
import { defaultStateDirectory } from "./state-directory.ts";
import { coordinatorIdentity } from "./cli-fixture-identity.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const ATTENTION = {
  repo: "owner/repo",
  issue: 1,
  label: "agent:needs-attention",
};
const args = (repo: string, stateDir: string, extra: string[] = []) => [
  "run",
  "--issue",
  "1",
  "--repo",
  repo,
  "--state-dir",
  stateDir,
  "--route-saved-state",
  "--runner",
  "sandcastle",
  "--model",
  "new-model",
  "--codex-home",
  join(stateDir, "codex"),
  ...extra,
];

interface Paths {
  repo: string;
  // The canonical state directory, under the fixture's own home.
  stateDir: string;
  // A state directory that is not the canonical one.
  alternate: string;
}
interface Options {
  tracker?: unknown;
  extra?: string[];
  fetchIssue?: () => Promise<unknown>;
  createWriters?: () => unknown;
  createPhaseRunner?: () => Promise<unknown>;
}

function issueTracker() {
  const labels: unknown[] = [];
  return {
    labels,
    tracker: {
      addIssueLabel: async (request: unknown) => {
        labels.push(request);
      },
      listComments: async () => [],
      createComment: async () => ({ id: 1 }),
    },
  };
}

async function fixture(body: (paths: Paths) => Promise<void>) {
  const root = join(
    await realpath(tmpdir()),
    `factory-unstarted-${process.pid}-${Date.now()}-${Math.random()}`,
  );
  await mkdir(root, { recursive: true });
  const home = process.env.HOME;
  try {
    const repo = createScratchRepo(join(root, "repo"));
    git(repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
    await writeFile(
      join(repo, ".factory.json"),
      JSON.stringify({ setup: [], checks: ["true"] }),
    );
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "seed");
    // The canonical state directory derives from the home directory, so the fixture points HOME at its own.
    process.env.HOME = join(root, "home");
    const stateDir = defaultStateDirectory();
    await mkdir(stateDir, { recursive: true });
    const alternate = join(root, "alternate");
    await mkdir(alternate, { recursive: true });
    await body({ repo, stateDir, alternate });
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

const issue = async () => ({ title: "Task", body: "Do it", comments: [] });

async function quietly(body: (logged: unknown[]) => unknown) {
  const error = console.error;
  const logged: unknown[] = [];
  console.error = (message: unknown) => logged.push(message);
  try {
    return await body(logged);
  } finally {
    console.error = error;
  }
}

const run = (
  { repo, stateDir }: Pick<Paths, "repo" | "stateDir">,
  {
    tracker,
    extra,
    fetchIssue = issue,
    createWriters,
    createPhaseRunner,
  }: Options = {},
) =>
  main(
    args(repo, stateDir, extra).filter(
      (arg) =>
        !(extra?.includes("--no-writers") && arg === "--route-saved-state"),
    ),
    {
      coordinatorIdentity,
      fetchIssue,
      fetchOpenBlockers: async () => [],
      createWriters: (createWriters ??
        (() => ({ identity: { mode: "gh-fallback" }, tracker }))) as never,
      createPhaseRunner: (createPhaseRunner ??
        (async () => {
          throw new Error("runner failed");
        })) as never,
    },
  );

test("an issue fetch that fails on a first run adds agent:needs-attention", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        run(paths, {
          tracker,
          fetchIssue: async () => {
            throw new Error("issue read failed");
          },
        }),
        /issue read failed/u,
      ),
    );
    assert.deepEqual(labels, [ATTENTION]);
  }));

test("a missing .factory.json adds agent:needs-attention", () =>
  fixture(async (paths) => {
    git(paths.repo, "rm", "-q", ".factory.json");
    git(paths.repo, "commit", "-q", "-m", "drop config");
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(run(paths, { tracker }), /factory\.json/u),
    );
    assert.deepEqual(labels, [ATTENTION]);
  }));

test("a phase runner that cannot be created adds agent:needs-attention and keeps its error", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(run(paths, { tracker }), /runner failed/u),
    );
    assert.deepEqual(labels, [ATTENTION]);
  }));

test("writers that cannot open log the manual repair and keep the run's error", () =>
  fixture(async (paths) => {
    await quietly(async (logged) => {
      await assert.rejects(
        run(paths, {
          createWriters: () => {
            throw new Error("writer failed");
          },
        }),
        /writer failed/u,
      );
      assert.deepEqual(logged, [
        "Could not add the agent:needs-attention label to issue #1; add it in GitHub by hand",
      ]);
    });
  }));

test("--no-writers writes no label", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        run(paths, { tracker, extra: ["--no-writers"] }),
        /runner failed/u,
      ),
    );
    assert.deepEqual(labels, []);
  }));

test("a refusal that chose no label gets no second write", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        main(args(paths.repo, paths.stateDir), {
          coordinatorIdentity,
          fetchIssue: issue,
          fetchOpenBlockers: async () => ["owner/repo#2"],
          createWriters: (() => ({
            identity: { mode: "gh-fallback" },
            tracker,
          })) as never,
          createPhaseRunner: async () => assert.fail("no run"),
        }),
        /blocked by open issue/u,
      ),
    );
    assert.deepEqual(labels, []);
  }));

test("a refusal that chose a label gets no second write", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        main(args(paths.repo, paths.stateDir), {
          coordinatorIdentity,
          fetchIssue: issue,
          fetchOpenBlockers: async () => {
            throw new Error("blockers read failed");
          },
          createWriters: (() => ({
            identity: { mode: "gh-fallback" },
            tracker,
          })) as never,
          createPhaseRunner: async () => assert.fail("no run"),
        }),
        /blockers/u,
      ),
    );
    assert.deepEqual(labels, [ATTENTION]);
  }));

test("a request that finds the lease held leaves the labels of the run that holds it", () =>
  fixture(async (paths) => {
    await writeFile(join(paths.stateDir, "active-task.lock"), "{}");
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        run(paths, {
          tracker,
          createPhaseRunner: async () => ({
            run: () => assert.fail("no phase"),
            close: async () => {},
          }),
        }),
        /lock|lease/iu,
      ),
    );
    assert.deepEqual(labels, []);
  }));

test("a run in a state directory that is not the canonical one writes no label", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        run({ repo: paths.repo, stateDir: paths.alternate }, { tracker }),
        /runner failed/u,
      ),
    );
    assert.deepEqual(labels, []);
  }));

test("the fixture runner writes no label", () =>
  fixture(async (paths) => {
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(
        run(paths, { tracker, extra: ["--runner", "fixture"] }),
        /runner failed/u,
      ),
    );
    assert.deepEqual(labels, []);
  }));

test("a failure before the engine takes the lease leaves the labels of a run that holds it", () =>
  fixture(async (paths) => {
    await writeFile(join(paths.stateDir, "active-task.lock"), "{}");
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(run(paths, { tracker }), /runner failed/u),
    );
    assert.deepEqual(labels, []);
  }));

test("a failure while another repository's run holds its lease still adds the label", () =>
  fixture(async (paths) => {
    await writeFile(
      join(paths.stateDir, "repo-lease.other+project.lock"),
      "{}",
    );
    const { tracker, labels } = issueTracker();
    await quietly(() =>
      assert.rejects(run(paths, { tracker }), /runner failed/u),
    );
    assert.deepEqual(labels, [ATTENTION]);
  }));
