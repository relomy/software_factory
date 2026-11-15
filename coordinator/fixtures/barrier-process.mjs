// A fixture process for the two-process abandonment tests. It holds the real directory lease (running an
// engine task, an Explore run, or an abandonment) and stops at one deterministic barrier: it prints `ready`,
// then waits for a line on stdin. `go` continues; `crash` kills the process with no cleanup at all.
// Usage: node barrier-process.mjs <engine|explore|abandon> '<json configuration>'
import "../test-git-env.mjs";
import { createInterface } from "node:readline";
import { abandonExecution } from "../abandon.mjs";
import { saveRecordAtomically } from "../save-record.mjs";
import { runTask } from "../engine.mjs";
import { main } from "../cli.mjs";
import { exploreFixture } from "./explore.mjs";

const [mode, rawConfiguration] = process.argv.slice(2);
const configuration = JSON.parse(rawConfiguration);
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
      async run(phase, context) {
        if (!held) {
          held = true;
          await barrier();
        }
        if (phase === "readiness") return { result: "ready" };
        if (phase === "implementation")
          return { result: "implemented", head: "b".repeat(40) };
        if (phase === "checks") return { result: "passed" };
        return { result: "approved", reviewedHead: context.currentHead };
      },
    },
    configuration.stateDirectory,
    {
      coordinatorIdentity: { commit: head, dirty: false, dirtyDigest: null },
      hookGate: async () => ({ detected: false, evidence: [] }),
    }
  );
  return state.status;
}

async function explore() {
  const fixture = await exploreFixture({ after() {} });
  process.stdout.write(`repo ${fixture.args[2]}\n`);
  process.stdout.write(`state ${fixture.args[fixture.args.length - 1]}\n`);
  const run = fixture.dependencies.createPhaseRunner;
  if (configuration.at === "run")
    fixture.dependencies.createPhaseRunner = async (...args) => {
      const runner = await run(...args);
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
  return main(fixture.args, fixture.dependencies);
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
  const result = await { engine, explore, abandon }[mode]();
  process.stdout.write(`done ${result}\n`);
} catch (error) {
  process.stdout.write(`error ${error.message}\n`);
  process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
