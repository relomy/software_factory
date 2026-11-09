#!/usr/bin/env node

import { resolve } from "node:path";
import { FixturePhaseRunner } from "./fixture-runner.mjs";
import { defaultStateDirectory, loadTask, runTask } from "./engine.mjs";

async function main(args) {
  if (args[0] !== "run") throw new Error("Usage: node coordinator/cli.mjs run --task <task.json> [--state-dir <directory>]");
  const options = parseOptions(args.slice(1));
  if (!options.task) throw new Error("--task is required");

  const task = await loadTask(resolve(options.task));
  const stateDirectory = options.stateDir ? resolve(options.stateDir) : defaultStateDirectory();
  const state = await runTask(task, new FixturePhaseRunner(), stateDirectory);
  console.log(JSON.stringify({
    taskId: state.taskId,
    status: state.status,
    correctionCycles: state.correctionCycles,
    currentHead: state.currentHead,
    reviewedHeads: state.reviewedHeads,
    questions: state.questions ?? [],
    stateFile: resolve(stateDirectory, `${state.taskId}.json`),
  }, null, 2));
}

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--task") options.task = args[++index];
    else if (args[index] === "--state-dir") options.stateDir = args[++index];
    else throw new Error(`Unknown option: ${args[index]}`);
  }
  return options;
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
