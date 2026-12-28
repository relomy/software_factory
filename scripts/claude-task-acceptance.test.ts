import { encodeClaudeProjectPath } from "../coordinator/test-claude-project-path.ts";
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "../coordinator/test-git-env.ts";
import test from "node:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLeases } from "../coordinator/lease.ts";
import { SandcastlePhaseRunner } from "../coordinator/sandcastle-runner.ts";
import { sandboxExecAvailable } from "../coordinator/test-capabilities.ts";
import { agentPhaseHarness } from "../coordinator/agent-phase-harness.ts";
import { phaseContext } from "../coordinator/sandcastle-runner-fakes.ts";
import { childEnv } from "./test-support/child-env.ts";
import {
  isRecord,
  readJson,
  readJsonLines,
} from "./test-support/json-reader.ts";
import { createWorktree } from "../coordinator/node_modules/@ai-hero/sandcastle/dist/index.js";
import {
  induceCheckFailure,
  executeTask,
  taskConfiguration,
  verifyTask,
} from "./claude-task-acceptance.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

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
function refuseUnrecognisedRun(
  callOptions: { name?: string },
  refusals: string[],
) {
  if (
    callOptions.name !== undefined &&
    Object.hasOwn(FIXTURE_TURN_KINDS, callOptions.name)
  )
    return;
  const message = `fixture: unrecognised run name ${JSON.stringify(callOptions.name)}; known: ${Object.keys(FIXTURE_TURN_KINDS).join(", ")}`;
  refusals.push(message);
  throw new Error(message);
}

// The failure of an execution, with the refusals it caused in place of the runner's generic message.
function explainRefusals<Result>(
  execution: Promise<Result>,
  refusals: string[],
) {
  return execution.catch((error: unknown) => {
    if (refusals.length === 0) throw error;
    throw new Error(refusals.join("\n"), { cause: error });
  });
}

test("a run name the fake does not know fails with a message that says so", async () => {
  const refusals: string[] = [];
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

// The fake Claude CLI the acceptance runs in place of `claude`: it reads the prompt on stdin and answers by run name.
function fixtureSource() {
  return `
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
 // The wrapped sandbox.run refuses a run name the fake does not know before this process starts (and the runner would
 // hide this process's stderr), so this only guards a missing FIXTURE_RUN_NAME.
 if (!kind) {
   console.error('fixture: no known FIXTURE_RUN_NAME: ' + JSON.stringify(name));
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
 // Claude keeps a session's id across a resume and appends the turn to its file, so the file keeps the first prompt, which
 // holds the request. The standards review is a session of its own.
 const standards = name === 'factory-standards-review';
 const id = standards ? 'fixture-standards-review' : review ? 'fixture-review' : correction ? 'fixture-correction' : 'fixture-implementation';
 fs.appendFileSync(path.join(dir,id+'.jsonl'), [ {type:'user',message:{role:'user',content:prompt}}, {type:'assistant',message:{role:'assistant',model:'fixture-resolved',content:[]}} ].map(x=>JSON.stringify(x)).join('\\n')+'\\n');
 // A review turn's final message is prose: the standards review ends in its verdict, and the findings turn gives a
 // reviewed result that lists nothing.
 const final = standards
   ? 'Standards: PASS'
   : '<factory-result>' + JSON.stringify(review
     ? {result:'reviewed',findings:[],screenshotEvidence:null}
     : {result:'implemented',summary:'Fixture completed',prTitle:'feat: add greeting',prBody:'Add greeting.'}) + '</factory-result>';
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:id}));
 console.log(JSON.stringify({type:'result',is_error:false,result:final}));
});
`;
}

type Phase = Parameters<SandcastlePhaseRunner["run"]>[0];
type PhaseContext = Parameters<SandcastlePhaseRunner["run"]>[1];
interface Turn {
  stdout: string;
  commits: unknown[];
  iterations: { sessionId: string }[];
  resume?: () => Promise<Turn>;
}

// The path of the run repository a saved run records.
function repositoryPathOf(runRepository: unknown) {
  assert.ok(
    isRecord(runRepository) && typeof runRepository.repositoryPath === "string",
  );
  return runRepository.repositoryPath;
}

// Every name the real runner gives `sandbox.run` for the phases the acceptance runs, as the fake CLI would see it. The
// runner is driven here on any platform, so a renamed run fails this test, not only the nightly macOS run.
async function runNamesOf(phase: Phase, extra: Partial<PhaseContext> = {}) {
  const names: string[] = [];
  const reviewed = {
    result: "reviewed",
    findings: [],
    screenshotEvidence: null,
  };
  const block = (value: unknown) =>
    `<factory-result>${JSON.stringify(value)}</factory-result>`;
  const turn = (stdout: string): Turn => ({
    stdout,
    commits: [],
    iterations: [{ sessionId: "sess" }],
    resume: async () => turn(block(reviewed)),
  });
  const harness = await agentPhaseHarness(
    async (options: { name: string; resumeSession?: string }) => {
      names.push(options.name);
      if (options.resumeSession !== undefined) return turn(block(reviewed));
      if (options.name === "factory-standards-review")
        return { ...turn("Standards: PASS"), resume: undefined };
      if (phase === "review") return turn("1. A point.");
      return {
        stdout: block({
          result: "implemented",
          summary: "Done.",
          prTitle: "feat: x",
          prSummary: "Change",
          prEvidence: "Before and after",
          prMergeDanger: "Door and scope",
        }),
        commits: [],
        iterations: [{ sessionId: "sess" }],
      };
    },
    { provider: "claude", scriptedStandards: true },
  );
  try {
    await harness.runner
      .run(
        phase,
        phaseContext(harness.head, {
          captureEvidence: async () => undefined,
          ...extra,
        }),
      )
      .catch(() => undefined);
    return names;
  } finally {
    await harness.cleanup();
  }
}

test("the fake knows every run name the runner gives the acceptance's phases", async () => {
  const seen = new Set<string>();
  const phases: [Phase, Partial<PhaseContext>][] = [
    ["implementation", {}],
    ["correction", {}],
    ["review", {}],
    ["review", { prReview: true }],
  ];
  for (const [phase, extra] of phases)
    for (const name of await runNamesOf(phase, extra)) seen.add(name);
  assert.deepEqual(
    [...seen].toSorted(),
    Object.keys(FIXTURE_TURN_KINDS).toSorted(),
  );
});

test("the fake CLI exits 12 when it is given no run name", () => {
  const directory = mkdtempSync(join(tmpdir(), "task-fixture-"));
  try {
    writeFileSync(join(directory, "fixture.cjs"), fixtureSource());
    const run = (name: string | undefined) =>
      spawnSync(process.execPath, ["fixture.cjs"], {
        cwd: directory,
        input: "prompt",
        encoding: "utf8",
        env: {
          ...childEnv(),
          HOME: directory,
          CLAUDE_CODE_OAUTH_TOKEN: "fixture-token",
          ...(name === undefined ? {} : { FIXTURE_RUN_NAME: name }),
        },
      });
    assert.equal(run(undefined).status, 12);
    assert.match(run("factory-surprise").stderr, /no known FIXTURE_RUN_NAME/);
    assert.equal(run("factory-standards-review").status, 0);
    assert.match(run("factory-standards-review").stdout, /Standards: PASS/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a resumed turn of the fake CLI adds to its session file, as Claude does", () => {
  const directory = mkdtempSync(join(tmpdir(), "task-fixture-"));
  try {
    writeFileSync(join(directory, "fixture.cjs"), fixtureSource());
    for (const [name, prompt] of [
      ["factory-standards-review", "standards prompt"],
      ["factory-review", "the request"],
      ["factory-review", "a follow-up"],
    ])
      assert.equal(
        spawnSync(process.execPath, ["fixture.cjs"], {
          cwd: directory,
          input: prompt,
          encoding: "utf8",
          env: {
            ...childEnv(),
            HOME: directory,
            CLAUDE_CODE_OAUTH_TOKEN: "fixture-token",
            FIXTURE_RUN_NAME: name,
          },
        }).status,
        0,
      );
    const sessions = join(
      directory,
      ".claude",
      "projects",
      encodeClaudeProjectPath(realpathSync(directory)),
    );
    const prompts = (id: string) =>
      readJsonLines(readFileSync(join(sessions, `${id}.jsonl`), "utf8"))
        .filter(isRecord)
        .filter((line) => line.type === "user")
        .map((line) =>
          isRecord(line.message) ? line.message.content : undefined,
        );
    assert.deepEqual(prompts("fixture-review"), ["the request", "a follow-up"]);
    assert.deepEqual(prompts("fixture-standards-review"), ["standards prompt"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
        await writeFile(join(source, "fixture.cjs"), fixtureSource());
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
        const refusals: string[] = [];
        // Both adapters complete correction/review when the guard does not detect a change.
        runner = new SandcastlePhaseRunner({
          ...config.runner,
          createWorktreeImpl: async (options) => {
            const worktree = await createWorktree(options);
            return {
              ...worktree,
              async createSandbox(
                sandboxOptions: Parameters<typeof worktree.createSandbox>[0],
              ) {
                const sandbox = await worktree.createSandbox(sandboxOptions);
                return {
                  ...sandbox,
                  run(callOptions: Parameters<typeof sandbox.run>[0]) {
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
        let runRepository: unknown;
        if (tamper) {
          await assert.rejects(
            execution,
            /changed the source repository's git data/,
          );
          const stateDirectory = join(root, "state");
          const state = readJson(
            await readFile(join(stateDirectory, `${task.id}.json`), "utf8"),
          );
          assert.ok(isRecord(state));
          assert.equal(state.status, "failed");
          assert.equal(state.failedPhase, "checks");
          assert.equal(state.correctionCycles, 0);
          const sourceGitDiff = state.sourceGitDiff;
          assert.ok(
            isRecord(sourceGitDiff) && typeof sourceGitDiff.path === "string",
          );
          const diff = readJson(
            await readFile(join(stateDirectory, sourceGitDiff.path), "utf8"),
          );
          assert.ok(isRecord(diff));
          const changes = [
            `refs/heads/factory/${task.id}-baseline: deleted (was ${head})`,
          ];
          assert.deepEqual(diff.changes, changes);
          assert.equal(sourceGitDiff.lines, changes.length);
          runRepository = state.runRepository;
          assert.deepEqual(
            wrapped.calls.map((x) => x.phase),
            ["implementation", "checks"],
          );
        } else {
          const state = await execution;
          assert.equal(
            state.status,
            "human-review",
            JSON.stringify({ state, calls: wrapped.calls }),
          );
          verifyTask(state, wrapped.calls);
          runRepository = state.runRepository;
          assert.equal(
            git(
              repositoryPathOf(runRepository),
              "show",
              `${state.currentHead}:correction.txt`,
            ),
            "corrected",
          );
          assert.equal(
            git(
              repositoryPathOf(runRepository),
              "rev-parse",
              "factory/claude-task-acceptance-baseline",
            ),
            head,
          );
        }
        assert.equal(git(source, "rev-parse", "HEAD"), head);
        assert.equal(git(source, "status", "--porcelain"), "");
        assert.equal(git(repositoryPathOf(runRepository), "remote"), "");
        assert.deepEqual(await listLeases(join(root, "state")), []);
        assert.deepEqual(
          // The review records its standards session, its first turn and its list turn, one item each.
          wrapped.evidence
            .map((x) => x.phase)
            .filter((phase, index, phases) => phase !== phases[index - 1]),
          tamper
            ? ["implementation"]
            : ["implementation", "correction", "review"],
        );
        // The standards session's prompt does not hold the task's request, so its evidence is not a native session.
        for (const item of wrapped.evidence.filter(
          (x) => !("standardsReview" in x && x.standardsReview),
        )) {
          assert.equal(item.resolvedModel?.model, "fixture-resolved");
          assert.equal(item.promptEvidence?.form, "native-session");
          assert.ok(typeof item.session === "string");
          assert.doesNotMatch(item.session, /fixture-token/);
        }
      } finally {
        if (runner) await runner.close();
        await rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );
