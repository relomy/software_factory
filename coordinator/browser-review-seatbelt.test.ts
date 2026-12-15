// Browser validation under real Sandcastle and Seatbelt, through the runner's review phase, with a scripted stand-in
// for the codex CLI: no model, no credential. Skipped without macOS, the patched Sandcastle and the provisioned
// browser tooling; the Dashboard flow also needs a checkout (see docs/coordinator/browser-validation.md).
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { sandcastleRunner } from "./browser-review-runner.ts";
import type { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import {
  dashboardCheckout,
  dashboardSkipReason,
  hostTools,
  observation,
  reviewProcesses,
  scriptedCodex,
  survivors,
} from "./browser-seatbelt-fixtures.ts";
import {
  machCommand,
  MACH_PROBE,
  parseMachResults,
} from "./seatbelt-mach-fixtures.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

const RENDEZVOUS = `check_in:org.chromium.Chromium.MachPortRendezvousServer.${process.pid}`;
const UNRELATED = [
  `check_in:org.factory.unrelated.${process.pid}`,
  "lookup:com.apple.pasteboard.1",
  "lookup:com.apple.coreservices.launchservicesd",
];

interface Retention {
  status: string;
  screenshots: { name: string; path: string }[];
}

interface Evidence {
  browserValidation?: Retention;
}

async function dashboardRun(origin: string, setup: string[]) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "factory-browser-acceptance-")),
  );
  const source = join(root, "dashboard");
  execFileSync("git", [
    "clone",
    "--quiet",
    "--no-local",
    dashboardCheckout()!,
    source,
  ]);
  git(source, "remote", "set-url", "origin", origin);
  const head = git(source, "rev-parse", "HEAD");
  const bin = join(root, "bin");
  const codexHome = join(root, "codex-home");
  await mkdir(bin);
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
  const setMode = await scriptedCodex(bin, {
    script: MACH_PROBE,
    probes: [RENDEZVOUS, ...UNRELATED],
  });
  const hostPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${hostPath}`;
  const stateDirectory = join(root, "state");
  const runtimeDirectory = join(root, "runtime");
  const runner = sandcastleRunner(
    { repositoryPath: source },
    stateDirectory,
    {
      task: {
        id: "browser-acceptance",
        request: "Review the dashboard header link.",
        input: { head },
      },
      repositoryPath: source,
      branch: "factory/browser-acceptance",
      model: "gpt-6-luna",
      codexHome,
      checks: ["true"],
      setup,
      diagnosticsDirectory: join(stateDirectory, "diagnostics"),
      cacheDirectory: join(root, "cache"),
      runtimeDirectory,
    },
    { locateTools: hostTools },
  );
  const evidence: Evidence[] = [];
  return {
    root,
    runner,
    setMode,
    stateDirectory,
    runtimeDirectory,
    evidence,
    review: (signal?: AbortSignal) =>
      runner.run("review", {
        currentHead: head,
        startingCommit: head,
        signal,
        captureEvidence: async (item: Evidence) => {
          evidence.push(item);
          return { path: "unused", absolutePath: join(root, "unused") };
        },
      }) as Promise<{ result: string; summary?: string }>,
    async dispose() {
      process.env.PATH = hostPath;
      await runner.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function assertMachBoundary(mach: Record<string, number>) {
  assert.equal(mach[RENDEZVOUS], 0, "the rendezvous prefix is granted");
  for (const probe of UNRELATED)
    assert.equal(mach[probe], 1100, `${probe} stays denied`);
}

test(
  "an opted-in review drives the Dashboard fixtures in Chromium, keeps its screenshot, and leaves no process after a normal exit or the host's deadline",
  { skip: dashboardSkipReason(), timeout: 280_000 },
  async () => {
    // One install for the worktree all the run's sandboxes share.
    const run = await dashboardRun(
      "https://github.com/relomy/dk_dashboard.git",
      ["test -d node_modules || npm ci"],
    );
    const seen = new Set<string>();
    // The review in progress, so that a failed assertion ends it before the run's files are removed.
    let current: { end: () => void; outcome: Promise<unknown> } | undefined;
    try {
      for (const mode of ["close", "abandon", "hang"] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Reviews of one run are sequential.
        await run.setMode(mode);
        const deadline = new AbortController();
        let settled = false;
        const evidenceBefore = run.evidence.length;
        const review = run.review(deadline.signal);
        const outcome = review.then(
          (value) => ({ value }),
          (error: unknown) => ({ error: error as Error }),
        );
        void outcome.then(() => (settled = true));
        current = {
          end: () => deadline.abort(new Error("The test is ending")),
          outcome,
        };
        // oxlint-disable-next-line eslint/no-await-in-loop -- Reviews of one run are sequential.
        const report = await observation(
          run.runtimeDirectory,
          seen,
          () => settled,
        );
        if (!report) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- The review ended before the agent reported.
          const early = await outcome;
          assert.fail(
            `${mode}: the review ended early: ${"error" in early ? early.error.message : JSON.stringify(run.evidence)}`,
          );
        }

        // While everything runs: the flow, the grant's boundary and the processes to watch.
        assert.equal(report.flow[0], "/health", mode);
        assert.match(report.flow[1]!, /^\/live\/\w+$/u, mode);
        assert.equal(new URL(report.url).hostname, "127.0.0.1");
        assertMachBoundary(report.mach);
        assert.ok(
          report.temporaryDirectory.startsWith(run.runtimeDirectory),
          "browser profiles and temp files go to task-owned storage",
        );
        const running = reviewProcesses(run.root, [
          report.agentPid,
          report.serverPid,
        ]);
        const commands = running.map((entry) => entry.command).join("\n");
        assert.match(commands, /vite\.js --host 127\.0\.0\.1/u, mode);
        assert.match(commands, /chrome-headless-shell/u, mode);

        if (mode === "hang")
          deadline.abort(new Error("Run exceeded its deadline"));
        // oxlint-disable-next-line eslint/no-await-in-loop -- Let the waiting agent finish.
        else await writeFile(join(report.session, "go"), "");
        // oxlint-disable-next-line eslint/no-await-in-loop -- Reviews of one run are sequential.
        const ended = await outcome;
        if (mode === "hang")
          assert.match(
            "error" in ended ? ended.error.message : "completed",
            /Run exceeded its deadline/u,
          );
        else
          assert.equal(
            "value" in ended ? ended.value.result : ended.error.message,
            "reviewed",
            mode,
          );
        // oxlint-disable-next-line eslint/no-await-in-loop -- Observe teardown before the next review starts.
        const left = await survivors(run.root, running);
        // The model sandbox is idle, so nothing of the run may be running now.
        assert.deepEqual(left, [], `${mode}: survivors`);

        const retained = run.evidence
          .slice(evidenceBefore)
          .flatMap((item) => item.browserValidation ?? []);
        assert.deepEqual(
          retained.map((record) => record.screenshots.map((s) => s.name)),
          [["health-to-home.png"]],
          mode,
        );
        const path = join(
          run.stateDirectory,
          retained[0]!.screenshots[0]!.path,
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- Check each review's screenshot.
        const image = await readFile(path);
        // The PNG header's width and height are the viewport.
        assert.deepEqual(
          [image.readUInt32BE(16), image.readUInt32BE(20)],
          [1024, 768],
        );
        assert.ok(image.length > 5000, "a rendered page, not a blank one");
        if (process.env.FACTORY_TEST_BROWSER_SCREENSHOT)
          // oxlint-disable-next-line eslint/no-await-in-loop -- Optional copy for a person to look at.
          await writeFile(process.env.FACTORY_TEST_BROWSER_SCREENSHOT, image);
        console.log(
          `${mode}: watched ${running.length} processes, survivors 0, screenshot ${image.length} bytes`,
        );
      }

      // The run's model sandbox, which every other phase uses, still has no grant.
      const { sandbox } = run.runner as SandcastlePhaseRunner;
      const inModel = parseMachResults(
        (await sandbox!.exec(machCommand([RENDEZVOUS]))).stdout,
      );
      assert.equal(inModel[RENDEZVOUS], 1100);
    } finally {
      current?.end();
      await current?.outcome;
      await run.dispose();
    }
  },
);

test(
  "a review that is not opted in runs where the rendezvous name is denied",
  { skip: dashboardSkipReason(), timeout: 80_000 },
  async () => {
    const run = await dashboardRun(
      "https://github.com/relomy/dk_results.git",
      [],
    );
    try {
      await run.setMode("mach-only");
      const result = await run.review();
      const { mach } = JSON.parse(result.summary!) as {
        mach: Record<string, number>;
      };
      for (const probe of [RENDEZVOUS, ...UNRELATED])
        assert.equal(mach[probe], 1100, probe);
      assert.deepEqual(
        run.evidence.filter((i) => i.browserValidation),
        [],
      );
    } finally {
      await run.dispose();
    }
  },
);
