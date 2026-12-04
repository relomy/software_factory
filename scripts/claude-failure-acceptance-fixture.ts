// The fixture of the failure acceptance tests: a disposable source repository and a fixture runner that emits the
// native stream events a scenario observes, with switches for each failure the tests inject.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createSource } from "./claude-failure-acceptance.ts";
import type { StreamEvent } from "./claude-failure-acceptance/native-probes.ts";
import type {
  RunnerOptions,
  SignalledContext,
} from "./claude-failure-acceptance/scenario-types.ts";

interface FixtureSwitches {
  failClose?: boolean;
  noWitness?: boolean;
  hangClose?: boolean;
  omitWitness?: boolean;
  lateWitness?: boolean;
  readToken?: boolean;
}

// The runner options a scenario always sets, as the fixture runner reads them.
type ScenarioRunnerOptions = RunnerOptions & {
  task: { request: string };
  claudeTokenFile: string;
  modelSelection: { provider: string };
  repositoryPath: string;
};

// The saved run or Explore record, as the tests read it.
export interface SavedScenarioState {
  status?: string;
  cleanupError?: string;
  terminationReason?: string;
  finalEndedAt?: string;
  report?: string;
}

export async function fixture(
  t: TestContext,
  {
    failClose = false,
    noWitness = false,
    hangClose = false,
    omitWitness = false,
    lateWitness = false,
    readToken = false,
  }: FixtureSwitches = {}
) {
  const root = await mkdtemp(join(tmpdir(), "failure-acceptance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = await createSource(root);
  let entered: () => void;
  const started = new Promise<void>((yes) => {
    entered = yes;
  });
  let closing: () => void;
  const closed = new Promise<void>((yes) => {
    closing = yes;
  });
  let closeCalls = 0;
  let executionSignal: AbortSignal | undefined;
  const createRunner = (
    options: ScenarioRunnerOptions,
    emit: (event: StreamEvent) => void
  ) => ({
    async run(phase: string, { signal }: SignalledContext) {
      if (readToken)
        assert.equal(
          await readFile(options.claudeTokenFile, "utf8"),
          "fixture-credential"
        );
      executionSignal = signal;
      assert.equal(options.modelSelection.provider, "claude");
      assert.equal(options.repositoryPath.includes(root), true);
      assert.ok(["implementation", "exploration"].includes(phase));
      if (noWitness) {
        entered();
        throw new Error("private-provider-secret");
      }
      const aborted = new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        })
      );
      // An unrelated tool or echoed text must not start cancellation.
      emit({ type: "text", message: options.task.request });
      emit({
        type: "toolCall",
        name: "Read",
        formattedArgs: options.task.request,
      });
      emit({ type: "tool_call", name: "Bash", args: options.task.request });
      emit({ type: "raw", line: options.task.request });
      emit({ type: "toolCall", name: "Bash", formattedArgs: "sleep 180" });
      emit({
        type: "toolCall",
        name: "Bash",
        formattedArgs: options.task.request.match(
          /failure-witness-[a-f0-9-]+/u
        )![0],
      });
      emit({ type: "toolCall", name: "Bash", formattedArgs: {} });
      assert.equal(signal.aborted, false);
      const witnessEvent = {
        type: "toolCall",
        name: "Bash",
        formattedArgs: `printf '${options.task.request.match(/failure-witness-[a-f0-9-]+/u)![0]}'; sleep 180`,
      };
      if (lateWitness)
        signal.addEventListener("abort", () => emit(witnessEvent), {
          once: true,
        });
      else if (!omitWitness) emit(witnessEvent);
      entered();
      return aborted;
    },
    async close() {
      if (readToken)
        assert.equal(
          await readFile(options.claudeTokenFile, "utf8"),
          "fixture-credential"
        );
      closeCalls++;
      closing();
      if (hangClose) return new Promise(() => {});
      if (failClose) throw new Error("private close failure");
    },
  });
  return {
    root,
    ...source,
    createRunner,
    started,
    closed,
    closeCalls: () => closeCalls,
    signal: () => executionSignal,
    async state() {
      const name = (await readdir(join(root, "state"))).find((candidateName) =>
        candidateName.endsWith(".json")
      );
      return (JSON.parse as (text: string) => SavedScenarioState)(
        await readFile(join(root, "state", name!), "utf8")
      );
    },
  };
}
