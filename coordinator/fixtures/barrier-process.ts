// A fixture process for the two-process abandonment tests. It holds the real directory lease (running an
// engine task, an Explore run, or an abandonment) and stops at one deterministic barrier: it prints `ready`,
// then waits for a line on stdin. `go` continues; `crash` kills the process with no cleanup at all.
// Usage: node barrier-process.ts <engine|explore|abandon> '<json configuration>'
import "../test-git-env.ts";
import { createInterface } from "node:readline";
import { abandonExecution } from "../abandon.ts";
import { saveRecordAtomically } from "../save-record.ts";
import { runTask } from "../engine.ts";
import { main } from "../cli.ts";
import { exploreFixture } from "./explore.ts";

const [mode, rawConfiguration] = process.argv.slice(2);
const configuration = JSON.parse(rawConfiguration as string);
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();

async function barrier() {
  process.stdout.write("ready\n");
  const { value } = await input.next();
  if (value === "crash") process.kill(process.pid, "SIGKILL");
  if (value !== "go") throw new Error(`Unexpected barrier release: ${value}`);
}

const head = "a".repeat(40);

async function engine() {
  let held = false;
  const state = await runTask(
    {
      id: configuration.taskId,
      title: "Barrier task",
      request: "Implement the described behavior.",
      input: { head },
    },
    {
      async run(phase: string, context: { currentHead?: string }) {
        if (!held) {
          held = true;
          await barrier();
        }
        if (phase === "implementation")
          return { result: "implemented", head: "b".repeat(40) };
        if (phase === "checks") return { result: "passed" };
        return { result: "reviewed", reviewedHead: context.currentHead };
      },
    },
    configuration.stateDirectory,
    {
      coordinatorIdentity: { commit: head, dirty: false, dirtyDigest: null },
      hookGate: async () => ({ detected: false, evidence: [] }) as never,
    },
  );
  return state.status;
}

async function explore() {
  const fixture = await exploreFixture({ after() {} } as never);
  process.stdout.write(`repo ${fixture.args[2]}\n`);
  process.stdout.write(`state ${fixture.args[fixture.args.length - 1]}\n`);
  const run = fixture.dependencies.createPhaseRunner;
  if (configuration.at === "run")
    fixture.dependencies.createPhaseRunner = async (...args) => {
      const runner = await run!(...args);
      return {
        async run(...phaseArguments) {
          await barrier();
          return runner.run(...phaseArguments);
        },
      };
    };
  else {
    const create = fixture.github.createComment;
    fixture.github.createComment = async (...args) => {
      await barrier();
      return create(...args);
    };
  }
  return main(fixture.args, fixture.dependencies as never);
}

async function abandon() {
  const result = await abandonExecution({
    ...configuration,
    async save(path, contents) {
      await barrier();
      if (configuration.failSave) throw new Error("simulated save failure");
      await saveRecordAtomically(path, contents);
    },
  });
  return result.outcome;
}

try {
  const result = await { engine, explore, abandon }[
    mode as "engine" | "explore" | "abandon"
  ]();
  process.stdout.write(`done ${result}\n`);
} catch (error) {
  process.stdout.write(`error ${(error as Error).message}\n`);
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
