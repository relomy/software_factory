import { encodeClaudeProjectPath } from "../coordinator/test-claude-project-path.ts";
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import test from "node:test";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.ts";
import { sandboxExecAvailable } from "../coordinator/test-capabilities.ts";
import { createWorktree } from "../coordinator/node_modules/@ai-hero/sandcastle/dist/index.js";
import {
  induceCheckFailure,
  executeTask,
  taskConfiguration,
  verifyTask,
  describeCleanup,
} from "./claude-task-acceptance.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

test("cleanup evidence distinguishes a returned outcome from an exception", () => {
  assert.equal(describeCleanup(undefined), "engine close outcome unobserved");
  assert.equal(
    describeCleanup({ cleanupError: "close failed" }),
    "engine recorded cleanup failure",
  );
  assert.equal(
    describeCleanup({ status: "human-review" }),
    "engine close returned under ADR 0008 best effort; descendants unconfirmed",
  );
});

// The turn each run name is, as the fake CLI decides it. The coordinator names each run `factory-<phase>`.
const FIXTURE_TURN_KINDS = {
  "factory-implementation": "implementation",
  "factory-correction": "correction",
  "factory-review": "review",
  "factory-standards-review": "review",
};

// The runner turns any failure of the fake CLI into a generic "Claude invocation failed" and keeps the CLI's own
// message in diagnostics that the test deletes. A run name the fake does not know is therefore refused here, in the
// test, and the refusal is kept for `explainRefusals`.
function refuseUnrecognisedRun(callOptions, refusals) {
  if (Object.hasOwn(FIXTURE_TURN_KINDS, callOptions.name)) return;
  const message = `fixture: unrecognised run name ${JSON.stringify(callOptions.name)}; known: ${Object.keys(FIXTURE_TURN_KINDS).join(", ")}`;
  refusals.push(message);
  throw new Error(message);
}

// The failure of an execution, with the refusals it caused in place of the runner's generic message.
function explainRefusals(execution, refusals) {
  return execution.catch((error) => {
    if (refusals.length === 0) throw error;
    throw new Error(refusals.join("\n"), { cause: error });
  });
}

test("a run name the fake does not know fails with a message that says so", async () => {
  const refusals = [];
  refuseUnrecognisedRun({ name: "factory-review" }, refusals);
  assert.deepEqual(refusals, []);
  assert.throws(
    () => refuseUnrecognisedRun({ name: "factory-surprise" }, refusals),
    /unrecognised run name "factory-surprise"/,
  );
  const generic = new Error("Claude invocation failed");
  await assert.rejects(
    explainRefusals(Promise.reject(generic), refusals),
    /unrecognised run name "factory-surprise"/,
  );
  await assert.rejects(explainRefusals(Promise.reject(generic), []), generic);
});

for (const mode of ["native", "baseline-check-tamper", "baseline-setup-tamper"])
  test(
    `fake CLI production task assembly (${mode})`,
    {
      skip: process.platform !== "darwin" || !sandboxExecAvailable(),
      timeout: 120000,
    },
    async () => {
      const temporaryRoot = await realpath(
        await mkdtemp(join(tmpdir(), "task-native-")),
      );
      // Exercise native capture/resume above the project-directory hash boundary.
      const root = join(temporaryRoot, "long-project-path-".repeat(10));
      await mkdir(root, { mode: 0o700 });
      assert.ok(root.length > 200);
      let runner;
      try {
        const source = join(root, "source");
        createScratchRepo(source);
        await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
        await writeFile(
          join(source, "fixture.cjs"),
          `
${encodeClaudeProjectPath.toString()}
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', x => prompt += x);
process.stdin.on('end', () => {
 if(process.env.CLAUDE_CODE_OAUTH_TOKEN !== 'fixture-token') process.exit(10);
 // The coordinator names each run factory-<phase>, and a resumed turn keeps its run's name, so the name decides the
 // turn, not prompt wording.
 const name = process.env.FIXTURE_RUN_NAME;
 const kinds = ${JSON.stringify(FIXTURE_TURN_KINDS)};
 const kind = kinds[name];
 if (!kind) {
   console.error('fixture: unrecognised run name ' + JSON.stringify(name) + '; known: ' + Object.keys(kinds).join(', '));
   process.exit(12);
 }
 const review = kind === 'review';
 const correction = kind === 'correction';
 if (!review) {
   if(correction && !prompt.includes('[introduced]')) process.exit(11);
   fs.writeFileSync(correction ? 'correction.txt' : 'greeting.txt', correction ? 'corrected\\n' : 'hello\\n');
   cp.execFileSync('git', ['add', '.']);
   cp.execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid','commit','--quiet','-m',correction ? 'fix: correct fixture' : 'feat: add greeting']);
 }
 const dir = path.join(process.env.HOME,'.claude','projects',encodeClaudeProjectPath(process.cwd()));
 fs.mkdirSync(dir,{recursive:true});
 const id = review ? 'fixture-review' : correction ? 'fixture-correction' : 'fixture-implementation';
 fs.writeFileSync(path.join(dir,id+'.jsonl'), [ {type:'user',message:{role:'user',content:prompt}}, {type:'assistant',message:{role:'assistant',model:'fixture-resolved',content:[]}} ].map(x=>JSON.stringify(x)).join('\\n')+'\\n');
 // A review turn's final message is prose: the standards review ends in its verdict, and the findings turn gives a
 // reviewed result that lists nothing.
 const final = name === 'factory-standards-review'
   ? 'Standards: PASS'
   : '<factory-result>' + JSON.stringify(review
     ? {result:'reviewed',findings:[],screenshotEvidence:null}
     : {result:'implemented',summary:'Fixture completed',prTitle:'feat: add greeting',prBody:'Add greeting.'}) + '</factory-result>';
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}));
 console.log(JSON.stringify({type:'result',is_error:false,result:final}));
});
`,
        );
        git(source, "add", ".");
        git(
          source,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "test: initialize fixture",
        );
        const head = git(source, "rev-parse", "HEAD");
        const token = join(root, "token");
        await writeFile(token, "fixture-token", { mode: 0o600 });
        const task = {
          id: "claude-task-acceptance",
          title: "Add greeting",
          request: "Add greeting.txt containing hello",
          input: { head },
        };
        const config = taskConfiguration({ task, source, root, token });
        const tamper = mode.includes("tamper");
        const tamperCommand = `sh -c 'if [ "$(git branch --show-current)" = factory/claude-task-acceptance-baseline ]; then git update-ref -d refs/heads/factory/claude-task-acceptance-baseline; fi'`;
        const refusals = [];
        // Both adapters complete correction/review when the guard does not detect a change.
        runner = new SandcastlePhaseRunner({
          ...config.runner,
          createWorktreeImpl: async (options) => {
            const worktree = await createWorktree(options);
            return {
              ...worktree,
              async createSandbox(sandboxOptions) {
                const sandbox = await worktree.createSandbox(sandboxOptions);
                return {
                  ...sandbox,
                  run(callOptions) {
                    refuseUnrecognisedRun(callOptions, refusals);
                    return sandbox.run({
                      ...callOptions,
                      agent: {
                        ...callOptions.agent,
                        buildPrintCommand(args) {
                          const built =
                            callOptions.agent.buildPrintCommand(args);
                          return {
                            ...built,
                            command: built.command.replace(
                              /^claude /,
                              `FIXTURE_RUN_NAME=${JSON.stringify(callOptions.name)} ${JSON.stringify(process.execPath)} fixture.cjs `,
                            ),
                          };
                        },
                      },
                    });
                  },
                };
              },
            };
          },
          ...(mode === "baseline-check-tamper"
            ? { checks: [tamperCommand] }
            : {}),
          ...(mode === "baseline-setup-tamper"
            ? { setup: [tamperCommand] }
            : {}),
        });
        const wrapped = induceCheckFailure(runner);
        const execution = explainRefusals(
          executeTask({
            task,
            runner: wrapped,
            root,
            source,
            execution: config.execution,
            signal: AbortSignal.timeout(90000),
          }),
          refusals,
        );
        let state;
        if (tamper) {
          await assert.rejects(
            execution,
            /changed the source repository's git data/,
          );
          const stateDirectory = join(root, "state");
          state = JSON.parse(
            await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
          );
          assert.equal(state.status, "failed");
          assert.equal(state.failedPhase, "checks");
          assert.equal(state.correctionCycles, 0);
          const diff = JSON.parse(
            await readFile(
              join(stateDirectory, state.sourceGitDiff.path),
              "utf8",
            ),
          );
          assert.deepEqual(diff.changes, [
            `refs/heads/factory/${task.id}-baseline: deleted (was ${head})`,
          ]);
          assert.equal(state.sourceGitDiff.lines, diff.changes.length);
          assert.deepEqual(
            wrapped.calls.map((x) => x.phase),
            ["implementation", "checks"],
          );
        } else {
          state = await execution;
          assert.equal(
            state.status,
            "human-review",
            JSON.stringify({ state, calls: wrapped.calls }),
          );
          verifyTask(state, wrapped.calls);
          assert.equal(
            git(
              state.runRepository.repositoryPath,
              "show",
              `${state.currentHead}:correction.txt`,
            ),
            "corrected",
          );
          assert.equal(
            git(
              state.runRepository.repositoryPath,
              "rev-parse",
              "factory/claude-task-acceptance-baseline",
            ),
            head,
          );
        }
        assert.equal(git(source, "rev-parse", "HEAD"), head);
        assert.equal(git(source, "status", "--porcelain"), "");
        assert.equal(git(state.runRepository.repositoryPath, "remote"), "");
        await assert.rejects(access(join(root, "state", "active-task.lock")), {
          code: "ENOENT",
        });
        assert.deepEqual(
          wrapped.evidence.map((x) => x.phase),
          tamper
            ? ["implementation"]
            : ["implementation", "correction", "review"],
        );
        for (const item of wrapped.evidence) {
          assert.equal(item.resolvedModel.model, "fixture-resolved");
          assert.equal(item.promptEvidence.form, "native-session");
          assert.doesNotMatch(item.session, /fixture-token/);
        }
      } finally {
        if (runner) await runner.close();
        await rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );

test("only the first successful check is induced; other phases and close pass through", async () => {
  const seen = [];
  const runner = induceCheckFailure({
    async run(phase, context) {
      seen.push([phase, context.head]);
      return { result: phase === "checks" ? "passed" : "implemented" };
    },
    async close() {
      seen.push("close");
    },
  });
  assert.equal((await runner.run("implementation", {})).result, "implemented");
  assert.equal((await runner.run("checks", { head: "new" })).result, "failed");
  assert.equal((await runner.run("checks", { head: "base" })).result, "passed");
  await runner.close();
  assert.deepEqual(seen, [
    ["implementation", undefined],
    ["checks", "new"],
    ["checks", "base"],
    "close",
  ]);
  assert.equal(runner.calls[1].actual.result, "passed");
});

test("validation rejects an absent correction and accepts the complete phase sequence", () => {
  const calls = [
    "implementation",
    "checks",
    "checks",
    "correction",
    "checks",
    "review",
  ].map((phase) => ({ phase, actual: { result: "passed" } }));
  const state = {
    status: "human-review",
    correctionCycles: 1,
    checkAttempts: [{ attribution: [{ attribution: "introduced" }] }],
  };
  verifyTask(state, calls);
  assert.throws(() => verifyTask({ ...state, correctionCycles: 0 }, calls));
  assert.throws(() => verifyTask(state, calls.slice(0, -1)));
});
