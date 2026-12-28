import { encodeClaudeProjectPath } from "./test-claude-project-path.ts";
// Native Sandcastle/Seatbelt and a fake CLI: no real model, credential or network.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { errorMessageText } from "./error-output.ts";
import { claudeResult, claudeSystemInit } from "./provider-stream-fixtures.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { sandboxExecAvailable } from "./test-capabilities.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const SESSION = "native-fixture-session";

interface PrintingAgent {
  buildPrintCommand(args: unknown): { command: string };
}

type NativeRunOptions = Record<string, unknown> & { agent: PrintingAgent };

function isNativeRunOptions(options: unknown): options is NativeRunOptions {
  return (
    isRecord(options) &&
    isRecord(options.agent) &&
    typeof options.agent.buildPrintCommand === "function"
  );
}

// What the test reads of the evidence the runner captures for a turn.
interface TurnEvidence {
  promptEvidence: { form: unknown; sessionId: unknown; sessionPath: string };
  resolvedModel: { model: unknown };
  modelSelection: unknown;
}

const output = {
  result: "complete",
  experiments: [],
  ...Object.fromEntries(
    [
      "question",
      "reproduction",
      "findings",
      "competingExplanations",
      "solutions",
      "verdictReason",
      "nextAction",
      "limitations",
      "conclusion",
      "baseline",
      "missingEvidence",
    ].map((key) => [key, "fixture observation"]),
  ),
  verdict: "needs-decision",
  keyPoints: ["fixture observation"],
};

// One cell per phase. A missing first result is phase-agnostic prompt text (one cell); an invalid one is checked
// against each phase's allowed results, so every other phase runs its invalid cell.
// The review has no result schema and no Continuation (ADR 0021); its turns are tested in
// sandcastle-runner-implement-review.test.ts.
const cells: [string, string][] = [
  ["exploration", "missing"],
  ["implementation", "invalid"],
  ["correction", "invalid"],
];
for (const [phase, firstTurn] of cells) {
  test(
    `native Claude ${phase} fixture repairs ${firstTurn} result in the same captured session and keeps auth out of deterministic sandboxes`,
    {
      skip: process.platform !== "darwin" || !sandboxExecAvailable(),
      timeout: 60000,
    },
    async () => {
      const temporaryRoot = await realpath(
        await mkdtemp(join(tmpdir(), "factory-claude-native-")),
      );
      // Exercise native capture/resume above the project-directory hash boundary.
      const root = join(temporaryRoot, "long-project-path-".repeat(10));
      await mkdir(root, { mode: 0o700 });
      assert.ok(root.length > 200);
      let runner: SandcastlePhaseRunner | undefined;
      try {
        const source = join(root, "source");
        createScratchRepo(source);
        await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
        // The stand-in prints the stream lines of `claude --output-format stream-json` from the fixture module.
        const reportOf = (report: unknown) =>
          claudeResult(JSON.stringify({ report }), { sessionId: SESSION });
        const resumedLine = reportOf(
          phase === "exploration"
            ? output
            : {
                result: "question",
                questions: ["Fixture product question"],
                blocker: null,
              },
        );
        const firstLine = claudeResult(
          firstTurn === "missing"
            ? "Missing result deliberately"
            : '{"report":{"result":"wrong"}}',
          { sessionId: SESSION },
        );
        // Simulate the native CLI protocol/session format, including import on resume.
        await writeFile(
          join(source, "fixture.cjs"),
          `
${encodeClaudeProjectPath.toString()}
const fs = require('node:fs'); const path = require('node:path');
let prompt=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x=>prompt+=x);
process.stdin.on('end',()=>{
 if(process.env.CLAUDE_CODE_OAUTH_TOKEN !== 'fake-native-canary') process.exit(10);
 if(process.env.CLAUDE_CODE_TMPDIR !== process.env.TMPDIR) process.exit(11);
 // Every turn, the resumed one included, carries the phase's result schema (#865).
 const schemaAt=process.argv.indexOf('--json-schema');
 if(schemaAt<0 || !JSON.parse(process.argv[schemaAt+1]).properties.report) process.exit(14);
 const resumed=process.argv.includes('--resume');
 const dir=path.join(process.env.HOME,'.claude','projects',encodeClaudeProjectPath(process.cwd()));
 fs.mkdirSync(dir,{recursive:true}); const file=path.join(dir,'native-fixture-session.jsonl');
 if(resumed && !fs.readFileSync(file,'utf8').includes('Investigate native fixture')) process.exit(12);
 const records=[{type:'user',message:{role:'user',content:prompt}},{type:'assistant',message:{role:'assistant',model:'fixture-resolved',content:[]}}];
 fs.appendFileSync(file,records.map(x=>JSON.stringify(x)).join('\\n')+'\\n');
 console.log(${JSON.stringify(claudeSystemInit(SESSION))});
 console.log(resumed ? ${JSON.stringify(resumedLine)} : ${JSON.stringify(firstLine)});
});
`,
        );
        git(source, "add", ".");
        git(source, "commit", "--quiet", "-m", "fixture");
        const head = git(source, "rev-parse", "HEAD");
        const tokenFile = join(root, "token");
        await writeFile(tokenFile, "fake-native-canary", { mode: 0o600 });
        const absent = `node -e 'if(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.CODEX_HOME) process.exit(13)'`;
        runner = new SandcastlePhaseRunner({
          task: {
            id: "claude-native",
            request: "Investigate native fixture",
            input: { head },
          },
          repositoryPath: source,
          branch: "factory/claude-native",
          model: "sonnet",
          modelSelection: { provider: "claude", model: "sonnet" },
          claudeTokenFile: tokenFile,
          checks: [absent],
          exploration: phase === "exploration",
          setup: [absent],
          runtimeDirectory: join(root, "runtime"),
          cacheDirectory: join(root, "cache"),
          diagnosticsDirectory: join(root, "diagnostics"),
        });
        await runner.open(undefined, head);
        const { sandbox, taskSandboxes } = runner;
        assert.ok(sandbox);
        assert.ok(taskSandboxes);
        assert.equal((await sandbox.exec(absent)).exitCode, 0);
        assert.notEqual((await sandbox.exec("ls /tmp")).exitCode, 0);
        await taskSandboxes.withChecks(async (checks) =>
          assert.equal((await checks.exec(absent)).exitCode, 0),
        );
        await taskSandboxes.withBaselineChecks(head, async (checks) =>
          assert.equal((await checks.exec(absent)).exitCode, 0),
        );
        const nativeRun = sandbox.run.bind(sandbox);
        sandbox.run = (options: unknown) => {
          assert.ok(isNativeRunOptions(options));
          const agent = options.agent;
          return nativeRun({
            ...options,
            agent: {
              ...agent,
              buildPrintCommand(args: unknown) {
                const built = agent.buildPrintCommand(args);
                assert.match(
                  built.command,
                  /--permission-mode bypassPermissions/,
                );
                return {
                  ...built,
                  command: built.command.replace(
                    /^claude /,
                    `${JSON.stringify(process.execPath)} fixture.cjs `,
                  ),
                };
              },
            },
          });
        };
        const evidence: TurnEvidence[] = [];
        const result = await runner
          .run(
            phase,
            phaseContext(head, {
              signal: AbortSignal.timeout(30000),
              captureEvidence: async (item: TurnEvidence) => {
                evidence.push(item);
                return {
                  path: `turn-${evidence.length}`,
                  absolutePath: join(root, `turn-${evidence.length}`),
                };
              },
            }),
          )
          .catch(async (error: unknown) => {
            throw new Error(
              await readFile(
                join(
                  root,
                  "diagnostics",
                  `claude-native-${phase}-1-native-error.txt`,
                ),
                "utf8",
              ).catch(() => errorMessageText(error)),
            );
          });
        assert.ok(isRecord(result));
        assert.equal(
          result.result,
          phase === "exploration" ? "complete" : "question",
        );
        assert.equal(evidence.length, 2);
        for (const item of evidence) {
          assert.equal(item.promptEvidence.form, "native-session");
          assert.equal(item.promptEvidence.sessionId, SESSION);
          assert.ok(
            item.promptEvidence.sessionPath.startsWith(
              join(root, "diagnostics", "claude-sessions"),
            ),
          );
          assert.equal(item.resolvedModel.model, "fixture-resolved");
          assert.deepEqual(item.modelSelection, {
            provider: "claude",
            model: "sonnet",
          });
          assert.equal(
            // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
            (await stat(item.promptEvidence.sessionPath)).mode & 0o777,
            0o600,
          );
        }
        const [, second] = evidence;
        assert.ok(second);
        const text = await readFile(second.promptEvidence.sessionPath, "utf8");
        assert.match(text, /Investigate native fixture/);
        assert.match(
          text,
          firstTurn === "missing"
            ? /You ended without/
            : /Give exactly one corrected result/,
        );
        assert.doesNotMatch(text, /fake-native-canary/);
        await runner.close();
        assert.ok(
          (await readdir(join(root, "diagnostics", "claude-sessions"))).length,
        );
      } finally {
        if (runner) await runner.close().catch(() => {});
        // Fixture has no descendants and both native command invocations have exited.
        await rm(temporaryRoot, { recursive: true, force: true });
      }
    },
  );
}
