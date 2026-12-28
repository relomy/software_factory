// Which sandboxes of a run receive the browser grant, at the phase runner seam.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GNU_SED_DIRECTORY } from "./gnu-sed.ts";
import {
  CHROMIUM_RENDEZVOUS_PREFIX,
  machServiceGrant,
} from "./browser-review-runner.ts";
import {
  factoryResult,
  FIXTURE_TOOLS,
  withBrowserRunner,
} from "./browser-review-fixtures.ts";

const PREFIX = CHROMIUM_RENDEZVOUS_PREFIX;

// The factory-side narrowness of the Mach grant (ADR 0014): Sandcastle's own check refuses profile text but accepts
// `com.apple.*`, so a name outside one narrow dot-terminated namespace must be refused before it reaches Sandcastle.
const TOO_WIDE: unknown[] = [
  "",
  "com.",
  "com.apple.",
  "org.chromium.",
  "org.chromium.Chromium",
  'org.chromium.Chromium."))(allow default)(deny file-write* (literal "/x',
  "org.chromium.Chromium. ",
  ".org.chromium.Chromium.",
  "org..chromium.Chromium.",
  "org.chromium.Chromium.*",
  ["org.chromium.Chromium."],
];

test("a grant wider than a three-label namespace is rejected before it reaches Sandcastle", () => {
  for (const prefix of TOO_WIDE)
    assert.throws(
      () => machServiceGrant(prefix),
      { name: "TypeError", message: /three labels/u },
      JSON.stringify(prefix),
    );
});

test("the Chromium rendezvous prefix passes the check and becomes one register and one lookup prefix", () => {
  assert.deepEqual(machServiceGrant(CHROMIUM_RENDEZVOUS_PREFIX), {
    register: [`${CHROMIUM_RENDEZVOUS_PREFIX}*`],
    lookup: [`${CHROMIUM_RENDEZVOUS_PREFIX}*`],
  });
});

test("an opted-in review runs the reviewer in a review-only sandbox with the grant and read-only tooling", () =>
  withBrowserRunner({}, async (harness) => {
    const result = await harness.review();

    assert.equal(result.result, "reviewed");
    const [model, review] = harness.sandboxes;
    assert.equal(harness.sandboxes.length, 2);
    assert.deepEqual(harness.agentSandboxes(), [review]);
    assert.deepEqual(review!.options.machServices, {
      register: [`${PREFIX}*`],
      lookup: [`${PREFIX}*`],
    });
    // The review sandbox differs from the model sandbox only by the grant, the tooling and the diff base's worktree.
    const [base] = review!.options.mounts.slice(-1);
    assert.equal(base!.hostPath, base!.sandboxPath);
    assert.deepEqual(review!.options.mounts, [
      ...model!.options.mounts,
      {
        hostPath: FIXTURE_TOOLS.directory,
        sandboxPath: FIXTURE_TOOLS.directory,
        readonly: true,
      },
      base,
    ]);
    assert.deepEqual(review!.options.env, {
      ...model!.options.env,
      PLAYWRIGHT_BROWSERS_PATH: FIXTURE_TOOLS.browsersPath,
    });
    assert.ok(!review!.options.mounts.some((m) => m.hostPath === "/tmp"));
    // The reviewer commits with the same toolchain PATH as in the model sandbox.
    assert.equal(review!.hostPath, model!.hostPath);
    // GNU sed comes first when it is installed, then the dotnet shim's directory, then the Git tool's.
    const leading = [
      ...(existsSync(GNU_SED_DIRECTORY) ? [GNU_SED_DIRECTORY] : []),
      join(harness.root, "cache", "dotnet", "bin"),
      join(harness.root, "git-tool"),
    ];
    assert.ok(review!.hostPath!.startsWith(`${leading.join(":")}:`));
    assert.notEqual(
      process.env.PATH,
      review!.hostPath,
      "the host PATH is back",
    );
    assert.equal(review!.closed, true, "closed as soon as the phase ended");
    assert.equal(model!.closed, false);
    assert.deepEqual(harness.granted(), [review]);
    assert.equal(model!.options.env.PLAYWRIGHT_BROWSERS_PATH, undefined);
  }));

test("checks and every other model phase of an opted-in run get no grant", () =>
  withBrowserRunner(
    {
      script: {
        agent: async () => ({
          stdout: factoryResult({ result: "question", questions: ["q"] }),
        }),
      },
    },
    async (harness) => {
      // Check temp dirs are a Seatbelt concern with their own tests; the checks phase only needs a writable root.
      Object.assign(harness.runner, {
        prepareCheckEnvironment: async () => tmpdir(),
      });
      await harness.runner.run("checks", harness.context());
      for (const phase of ["implementation", "correction"])
        // oxlint-disable-next-line eslint/no-await-in-loop -- One run's phases are sequential.
        await harness.runner.run(phase, harness.context({ findings: ["f"] }));

      assert.deepEqual(harness.granted(), []);
      const [model, checks] = harness.sandboxes;
      assert.equal(harness.sandboxes.length, 2);
      assert.equal(checks!.runs.length, 0);
      assert.equal(model!.runs.length, 2);
      for (const sandbox of harness.sandboxes)
        assert.ok(
          !sandbox.options.mounts.some(
            (mount) => mount.hostPath === FIXTURE_TOOLS.directory,
          ),
        );
    },
  ));

const EXPLORATION = Object.fromEntries(
  [
    "question",
    "reproduction",
    "findings",
    "competingExplanations",
    "solutions",
    "nextAction",
    "limitations",
    "conclusion",
    "baseline",
    "missingEvidence",
    "verdictReason",
  ].map((field) => [field, "none"]),
);
Object.assign(EXPLORATION, { verdict: "easy-call", keyPoints: ["none"] });

test("an Explore run of the allowlisted repository explores in the model sandbox, with no grant and no browser", () =>
  withBrowserRunner(
    {
      runKind: { exploration: true },
      locateTools: () => {
        throw new Error("tooling must not be looked up");
      },
      script: {
        agent: async () => ({
          stdout: factoryResult({
            ...EXPLORATION,
            experiments: [],
            result: "complete",
          }),
        }),
      },
    },
    async (harness) => {
      await harness.runner.run("exploration", harness.context());

      assert.equal(harness.sandboxes.length, 1);
      assert.equal(harness.sandboxes[0]!.runs.length, 1);
      assert.deepEqual(harness.granted(), []);
      assert.doesNotMatch(
        JSON.stringify(harness.sandboxes[0]!.runs[0]!.promptArgs),
        /playwright|chromium|browser validation/i,
      );
    },
  ));

const NOT_OPTED_IN = [
  {
    name: "a repository off the allowlist",
    setup: { origin: "https://github.com/relomy/dk_results.git" },
  },
  {
    name: "a repository whose name only starts like an allowed one",
    setup: { origin: "git@github.com:relomy/dk_dashboard_fork.git" },
  },
  {
    name: "an origin that is not on GitHub",
    setup: { origin: "/srv/mirrors/dk_dashboard.git" },
  },
];

for (const { name, setup } of NOT_OPTED_IN)
  test(`${name} reviews in the model sandbox, with no grant and no mention of a browser`, () =>
    withBrowserRunner(
      {
        ...setup,
        locateTools: () => {
          throw new Error("tooling must not be looked up");
        },
      },
      async (harness) => {
        await harness.review();

        assert.equal(harness.sandboxes.length, 1);
        assert.deepEqual(harness.granted(), []);
        const [run] = harness.sandboxes[0]!.runs;
        assert.equal(run!.promptArgs.browserValidation ?? "", "");
        assert.doesNotMatch(
          JSON.stringify(run!.promptArgs),
          /playwright|chromium|browser validation/i,
        );
        assert.ok(
          !harness.evidence.some((item) => "browserValidation" in item),
        );
      },
    ));

test("the allowlist matches the GitHub slug whatever the origin URL's form or letter case", () =>
  withBrowserRunner(
    { origin: "git@github.com:Relomy/DK_Dashboard.git" },
    async (harness) => {
      await harness.review();
      assert.equal(harness.granted().length, 1);
    },
  ));

test("the repository's Playwright is read from the task worktree the review sandbox runs, not the source checkout", () => {
  const asked: (string | undefined)[] = [];
  return withBrowserRunner(
    {
      taskWorktreePath: join(tmpdir(), "task-worktree-of-the-head"),
      repositoryPlaywright: async (_tools, { worktreePath }) => {
        asked.push(worktreePath);
        return undefined;
      },
    },
    async (harness) => {
      await harness.review();
      assert.deepEqual(asked, [join(tmpdir(), "task-worktree-of-the-head")]);
    },
  );
});

test("the review's abort signal reaches the host's Chromium install", () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  return withBrowserRunner(
    {
      repositoryPlaywright: async (_tools, { signal }) => {
        received = signal;
        return undefined;
      },
    },
    async (harness) => {
      await harness.review({ signal: controller.signal });
      assert.equal(received, controller.signal);
    },
  );
});

test("a repository whose own Playwright cannot launch Chromium stops the review with an environment error naming both versions", () => {
  let probes = 0;
  return withBrowserRunner(
    {
      repositoryPlaywright: async () => ({ version: "1.66.0" }),
      script: {
        startup: async () => {
          probes += 1;
          return probes === 1
            ? { exitCode: 0, stdout: "FACTORY_BROWSER_READY\n", stderr: "" }
            : {
                exitCode: 1,
                stdout: "",
                stderr: "browserType.launch: Executable doesn't exist",
              };
        },
      },
    },
    async (harness) => {
      await assert.rejects(
        harness.review(),
        /environment error.*1\.66\.0.*1\.65\.1.*Executable doesn't exist/su,
      );
      assert.deepEqual(harness.agentSandboxes(), []);
    },
  );
});

test("a repository whose own Playwright launch hangs stops the review with an environment error naming both versions", () =>
  withBrowserRunner(
    {
      repositoryPlaywright: async () => ({ version: "1.66.0" }),
      startupTimeoutMs: 50,
      script: {
        startup: (() => {
          let probes = 0;
          return async () => {
            probes += 1;
            return probes === 1
              ? { exitCode: 0, stdout: "FACTORY_BROWSER_READY\n", stderr: "" }
              : new Promise<never>(() => {});
          };
        })(),
      },
    },
    async (harness) => {
      await assert.rejects(
        harness.review(),
        /environment error.*1\.66\.0.*1\.65\.1.*did not finish/su,
      );
      assert.deepEqual(harness.agentSandboxes(), []);
    },
  ));

test("a repository with its own Playwright stops the review with an environment error when the factory's launch fails", () =>
  withBrowserRunner(
    {
      repositoryPlaywright: async () => ({ version: "1.66.0" }),
      script: {
        startup: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: "browserType.launch: Executable doesn't exist",
        }),
      },
    },
    async (harness) => {
      await assert.rejects(harness.review(), (error: Error) => {
        assert.match(
          error.message,
          /environment error.*1\.66\.0.*1\.65\.1.*Executable doesn't exist/su,
        );
        // The factory's own launch failed first: the message must not say the repository's package did not launch.
        assert.doesNotMatch(
          error.message,
          /did not launch for the repository/u,
        );
        return true;
      });
      assert.deepEqual(harness.agentSandboxes(), []);
    },
  ));

test("a repository that declares playwright but whose version cannot be read is probed against the factory's browsers and stops the review naming its lockfile", () => {
  let probes = 0;
  return withBrowserRunner(
    {
      repositoryPlaywright: async () => ({ lockfile: "yarn.lock" }),
      script: {
        startup: async () => {
          probes += 1;
          return {
            exitCode: 1,
            stdout: "",
            stderr: "browserType.launch: Executable doesn't exist",
          };
        },
      },
    },
    async (harness) => {
      await assert.rejects(
        harness.review(),
        /environment error.*lockfile format of yarn\.lock.*not one the factory can read.*Executable doesn't exist/su,
      );
      assert.equal(probes, 1, "only the factory's browsers are probed");
      assert.deepEqual(harness.agentSandboxes(), []);
    },
  );
});

test("a repository that does not declare playwright keeps the reviewer's browser tools working when the probe passes and does not stop the review when it fails", () =>
  withBrowserRunner({}, async (harness) => {
    await harness.review();
    assert.equal(harness.agentSandboxes().length, 1);
  }).then(() =>
    withBrowserRunner(
      {
        repositoryPlaywright: async () => undefined,
        script: {
          startup: async () => ({
            exitCode: 1,
            stdout: "",
            stderr: "browserType.launch: Executable doesn't exist",
          }),
        },
      },
      async (harness) => {
        await harness.review();
        assert.equal(harness.agentSandboxes().length, 1);
      },
    ),
  ));
