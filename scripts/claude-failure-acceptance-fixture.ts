// The fixture of the failure acceptance tests: a disposable source repository and a fixture runner that emits the
// native stream events a scenario observes, with switches for each failure the tests inject.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  createSource,
  type RunnerOptions,
  type SignalledContext,
  type StreamEvent,
} from "./claude-failure-acceptance.ts";
import { fields, type Fields } from "../coordinator/shape-parsers.ts";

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

// The scenario's witness nonce, which every scenario request carries.
function witnessNonce(request: string) {
  const [nonce] = request.match(/failure-witness-[a-f0-9-]+/u) ?? [];
  assert.ok(nonce, "the request carries a witness nonce");
  return nonce;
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
  }: FixtureSwitches = {},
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
    emit: (event: StreamEvent) => void,
  ) => ({
    async run(phase: string, { signal }: SignalledContext) {
      if (readToken)
        assert.equal(
          await readFile(options.claudeTokenFile, "utf8"),
          "fixture-credential",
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
        }),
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
        formattedArgs: witnessNonce(options.task.request),
      });
      emit({ type: "toolCall", name: "Bash", formattedArgs: {} });
      assert.equal(signal.aborted, false);
      const witnessEvent = {
        type: "toolCall",
        name: "Bash",
        formattedArgs: `printf '${witnessNonce(options.task.request)}'; sleep 180`,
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
          "fixture-credential",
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
    // The saved run or Explore record, a JSON object whose fields the tests read.
    async state(): Promise<Fields> {
      const name = (await readdir(join(root, "state"))).find((candidateName) =>
        candidateName.endsWith(".json"),
      );
      assert.ok(name, "the run saved its state");
      const saved = await readFile(join(root, "state", name), "utf8");
      return fields(JSON.parse(saved), "saved state");
    },
  };
}
