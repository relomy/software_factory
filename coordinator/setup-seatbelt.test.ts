// Real Sandcastle and Seatbelt, no model, no credentials (a placeholder auth.json satisfies the runner's preflight).
// Shows the repo's setup running in the model sandbox through the production path: sequential in file order,
// visible to later execs on the shared worktree, and a failing command failing the open with nothing left open.
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without Command Line Tools Git.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { shellQuote } from "./shell-quote.ts";
import { skipReason, withRunner } from "./setup-seatbelt-fixture.ts";
import { fields, type Fields } from "./shape-parsers.ts";
import { openTaskSandboxes } from "./task-sandboxes.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

test(
  "the agent zsh heredoc probe writes and reads back content under Seatbelt",
  { skip: skipReason() },
  async () => {
    await withRunner([], async ({ runner }) => {
      await runner.open();
      // Calls the probe directly: only a real Seatbelt sandbox (macOS) can show it passing end to end.
      const tempDirectory = await runner.createAgentTempDirectory();
      try {
        await runner.probeAgentSandbox(tempDirectory);
      } finally {
        await rm(tempDirectory, { recursive: true, force: true });
      }
    });
  },
);

test(
  "a zsh heredoc works under Seatbelt with the env the agent phase passes to the model",
  { skip: skipReason() },
  async () => {
    await withRunner([], async ({ runner, head }) => {
      await runner.open();
      // macOS-only real-sandbox seam: only Seatbelt denies the default zsh temp prefix, so the production
      // run path supplies the agent env and a real zsh in the same sandbox exercises it.
      const sandbox = runner.sandbox;
      assert.ok(sandbox);
      let agentEnv: Fields | undefined;
      let heredoc:
        | { exitCode: number; stdout: string; stderr?: string }
        | undefined;
      sandbox.run = async (options) => {
        const agent = fields(fields(options, "options").agent, "agent");
        agentEnv =
          agent.env === undefined ? undefined : fields(agent.env, "agent.env");
        const env = Object.entries(agentEnv ?? {})
          .map(([name, value]) => `${name}='${value}'`)
          .join(" ");
        heredoc = await sandbox.exec(
          `${env} zsh -c 'cat <<EOF\nfactory-heredoc\nEOF'`,
        );
        return {
          stdout:
            '<factory-result>{"result":"question","questions":["q"]}</factory-result>',
          commits: [],
          iterations: [{}],
        };
      };
      await runner.run("implementation", {
        currentHead: head,
        phaseAttempt: 1,
        observation: undefined,
        recordSourceGitNotes: () => {},
      });
      assert.ok(agentEnv?.TMPDIR, "the agent phase passes a TMPDIR");
      assert.equal(heredoc?.stderr, "");
      assert.equal(heredoc?.exitCode, 0);
      assert.equal(heredoc?.stdout.trim(), "factory-heredoc");
    });
  },
);

test(
  "the Claude Bash hook runs in the model sandbox and blocks a /tmp write, and the shell's PATH and variables match those without ZDOTDIR",
  { skip: skipReason() },
  async () => {
    await withRunner([], async ({ runner }) => {
      await runner.open();
      const sandbox = runner.sandbox;
      assert.ok(sandbox);
      const tempDirectory = await runner.createAgentTempDirectory();
      try {
        const hook = join(tempDirectory, "claude-shell", "claude-bash-hook.ts");
        const call = (command: string) =>
          `printf %s ${shellQuote(JSON.stringify({ tool_input: { command } }))} | ${shellQuote(process.execPath)} ${shellQuote(hook)}`;
        const blocked = await sandbox.exec(
          `${call("cp a.ts /tmp/a.ts.bak && echo ran")}; echo "exit=$?"`,
        );
        assert.match(blocked.stdout + blocked.stderr, /\$TMPDIR/u);
        assert.match(blocked.stdout, /exit=2/u);
        const allowed = await sandbox.exec(
          `${call('rg "/tmp" docs')}; echo "exit=$?"`,
        );
        assert.match(allowed.stdout, /exit=0/u);
        // The real zsh: ZDOTDIR splits `$F`, and the other variables the shell sees are unchanged.
        const env = `TMPDIR=${shellQuote(tempDirectory)} TMPPREFIX=${shellQuote(join(tempDirectory, "zsh-"))}`;
        const script = shellQuote('env | sort; echo "PATH=$PATH"');
        const without = await sandbox.exec(`${env} zsh -c ${script}`);
        const withDir = await sandbox.exec(
          `${env} ZDOTDIR=${shellQuote(join(tempDirectory, "claude-shell"))} zsh -c ${script}`,
        );
        const lines = (output: string) =>
          output.split("\n").filter((line) => !line.startsWith("ZDOTDIR="));
        assert.deepEqual(lines(withDir.stdout), lines(without.stdout));
        const split = await sandbox.exec(
          `${env} ZDOTDIR=${shellQuote(join(tempDirectory, "claude-shell"))} zsh -c ${shellQuote('F="a b"; set -- $F; echo $# --include=*.nosuchext')}`,
        );
        assert.equal(split.stdout.trim(), "2 --include=*.nosuchext");
      } finally {
        await rm(tempDirectory, { recursive: true, force: true });
      }
    });
  },
);

test(
  "setup commands run sequentially in file order and their files are visible to later execs on the shared worktree",
  { skip: skipReason() },
  async () => {
    await withRunner(
      [
        // The first is slower: parallel execution (Sandcastle 0.14.0 hooks) would write "second" first.
        "sleep 1 && echo first >> order.log",
        "echo second >> order.log",
        "echo ran > setup.marker",
        "echo setup stdout; echo setup stderr >&2",
      ],
      async ({ runner }) => {
        await runner.open();
        const setupPrefix = `setup-seatbelt-setup-model-run-test-run-id-pid-${process.pid}-attempt-001-command-04`;
        const files = await readdir(runner.diagnosticsDirectory);
        assert.ok(files.includes(`${setupPrefix}.events.jsonl`));
        assert.ok(files.includes(`${setupPrefix}.stdout`));
        assert.ok(files.includes(`${setupPrefix}.stderr`));
        const setupRecord = fields(
          JSON.parse(
            await readFile(
              join(runner.diagnosticsDirectory, `${setupPrefix}.json`),
              "utf8",
            ),
          ),
          "setup record",
        );
        assert.equal(setupRecord.exitCode, 0);
        assert.equal(setupRecord.runId, "test-run-id");
        assert.equal(setupRecord.coordinatorPid, process.pid);
        assert.match(
          await readFile(
            join(runner.diagnosticsDirectory, `${setupPrefix}.stderr`),
            "utf8",
          ),
          /setup stderr/,
        );
        const setupEvents = (
          await readFile(
            join(runner.diagnosticsDirectory, `${setupPrefix}.events.jsonl`),
            "utf8",
          )
        )
          .trim()
          .split("\n")
          .map((line) => fields(JSON.parse(line), "setup event"));
        assert.deepEqual(
          setupEvents.map(({ event }) => event),
          ["started", "finished"],
        );
        assert.equal(
          (await stat(runner.diagnosticsDirectory)).mode & 0o777,
          0o700,
        );
        for (const extension of ["events.jsonl", "stdout", "stderr", "json"]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect one fixture artifact at a time.
          const info = await stat(
            join(runner.diagnosticsDirectory, `${setupPrefix}.${extension}`),
          );
          assert.equal(info.mode & 0o777, 0o600);
        }
        assert.ok(runner.sandbox);
        const order = await runner.sandbox.exec("cat order.log");
        assert.equal(order.stdout, "first\nsecond\n");
        const marker = await runner.sandbox.exec("cat setup.marker");
        assert.equal(marker.stdout.trim(), "ran");
        // The checks sandbox shares the worktree, so it sees the same files, and runs the setup again itself.
        assert.ok(runner.taskSandboxes);
        await runner.taskSandboxes.withChecks(
          async (checks: {
            exec: (command: string) => Promise<{ stdout: string }>;
          }) => {
            assert.equal(
              (await checks.exec("cat setup.marker")).stdout.trim(),
              "ran",
            );
            assert.equal(
              (await checks.exec("cat order.log")).stdout,
              "first\nsecond\nfirst\nsecond\n",
            );
          },
        );
      },
    );
  },
);

test(
  "a setup command over its time limit fails the open, the process is stopped, and nothing is left open",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-setup-timeout-test-")),
    );
    try {
      const source = join(root, "app");
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "fixture");
      const head = git(source, "rev-parse", "main");
      const marker = `factory-setup-timeout-${process.pid}`;
      const started = Date.now();
      await assert.rejects(
        openTaskSandboxes({
          createWorktree,
          worktree: {
            cwd: source,
            branch: "factory/timeout",
            baseBranch: head,
          },
          sandboxProvider: seatbelt,
          optionsFor: () => ({}),
          // `setupCommands = []` in the untyped JavaScript reads as `never[]`.
          setupCommands: [`sleep 30 # ${marker}`] as never[],
          setupTimeoutMs: 500,
          // The untyped JavaScript destructures these with no default, so TypeScript requires each; unset as before.
          discardWorktree: undefined,
          recordSetup: undefined,
          recordModelSetup: undefined,
          prepareWorktree: undefined,
          prepareSetup: undefined,
          signal: undefined,
          onCleanupFailure: undefined,
          recordTaskWorkspace: undefined,
        }),
        (error) => {
          assert.ok(error instanceof Error && "setupFailure" in error);
          assert.equal(
            fields(error.setupFailure, "setupFailure").timedOut,
            true,
          );
          assert.match(
            error.message,
            /timed out in the model sandbox after 500ms/,
          );
          return true;
        },
      );
      assert.ok(Date.now() - started < 15_000);
      assert.equal(
        git(source, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
        1,
      );
      // Closing the sandbox stopped the command rather than leaving it running on the host.
      let running = true;
      for (let attempt = 0; attempt < 20 && running; attempt += 1) {
        try {
          execFileSync("pgrep", ["-f", marker], { stdio: "ignore" });
          // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
          await new Promise((resolve) => setTimeout(resolve, 250));
        } catch {
          running = false;
        }
      }
      assert.equal(running, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "a failing setup command preserves the failure and retains the native worktree under uncertainty",
  { skip: skipReason() },
  async () => {
    await withRunner(
      [
        "echo ok >> order.log",
        "echo broken >&2; exit 7",
        "echo never >> order.log",
      ],
      async ({ runner, source }) => {
        await assert.rejects(runner.open(), (error) => {
          assert.ok(error instanceof Error && "setupFailure" in error);
          assert.match(error.message, /exit code 7/);
          assert.match(error.message, /exit 7/);
          assert.deepEqual(error.setupFailure, {
            command: "echo broken >&2; exit 7",
            exitCode: 7,
            timedOut: false,
            output: "broken",
          });
          return true;
        });
        assert.equal(runner.sandbox, undefined);
        assert.equal(runner.taskSandboxes, undefined);
        // Unconfirmed descendants may still use the native task worktree.
        assert.equal(
          git(source, "worktree", "list", "--porcelain")
            .split("\n")
            .filter((line) => line.startsWith("worktree ")).length,
          2,
        );
      },
    );
  },
);
