import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defaultStateDirectory } from "./engine.ts";
import { contentDigest } from "./abandon.ts";
import {
  inspect,
  isInspectedState,
  type InspectedState,
} from "./status-inspection.ts";
import { isMissing } from "./missing-file.ts";
import { leaseCovers, listLeases } from "./lease.ts";
import { savedActivityTarget } from "./activity.ts";

type InspectRequest = Parameters<typeof inspect>[0];
type Task = Awaited<ReturnType<typeof inspect>>;
interface StatusOptions {
  json?: boolean;
  stateDir?: string;
  taskId?: string;
}
interface StatusError {
  scope: string;
  path: string;
  message: string;
}
/** A lease file the state directory holds: its path and the holder's record. */
interface HeldLease {
  path: string;
  taskId?: string;
  pid?: number;
  acquiredAt?: string;
  cleanupError?: string;
}
interface StatusResult {
  complete: boolean;
  errors: StatusError[];
  leases: HeldLease[];
  tasks: Task[];
  requestedTaskId: string | null;
}

export async function runStatusCommand(
  args: string[],
  dependencies: { observeProcess?: InspectRequest["observe"] } = {},
) {
  let options: StatusOptions;
  try {
    options = parse(args);
  } catch {
    console.error(
      "Usage: node coordinator/cli.ts status [--state-dir <path>] [--task-id <id>] [--json]",
    );
    return 2;
  }
  const directory = resolve(options.stateDir ?? defaultStateDirectory());
  const errors: StatusError[] = [];
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (!isMissing(error))
      errors.push({
        scope: "state directory",
        path: directory,
        message: "Cannot read state directory",
      });
    names = [];
  }
  const digests = new Map<string, string>();
  const leases: HeldLease[] = [];
  for (const { path, record } of await listLeases(directory)) {
    if (record && typeof record === "object" && !Array.isArray(record)) {
      const { taskId, pid, acquiredAt, cleanupError } = record;
      leases.push({ path, taskId, pid, acquiredAt, cleanupError });
    } else {
      errors.push({
        scope: "lease",
        path,
        message: "Cannot read or parse existing evidence",
      });
      leases.push({ path });
    }
  }
  const leaseErrors = errors.filter((error) => error.scope === "lease");
  const tasks: Task[] = [];
  for (const name of names
    .filter(
      (item) =>
        item.endsWith(".json") &&
        (!options.taskId || item === `${options.taskId}.json`),
    )
    .sort()) {
    const path = join(directory, name);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect one saved record or evidence path at a time.
    const state = await readJson(path, errors, "task state", digests);
    if (!state) continue;
    const taskId = name.slice(0, -5);
    if (state.taskId !== taskId) {
      errors.push({
        scope: "task state",
        path,
        message: "Task identity does not match state filename",
      });
      continue;
    }
    tasks.push(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect one saved record or evidence path at a time.
      await inspect({
        state,
        taskId,
        path,
        digest: digests.get(path)!,
        directory,
        lease: leases.find((held) => held.taskId === taskId) ?? null,
        // A repository's lease that cannot be read leaves only that repository's tasks incomplete.
        leaseErrors: leaseErrors.filter((error) =>
          leaseCovers(
            error.path,
            savedActivityTarget(
              state as Parameters<typeof savedActivityTarget>[0],
            )?.repo,
          ),
        ),
        errors,
        observe: dependencies.observeProcess!,
      }),
    );
  }
  tasks.sort((a, b) => {
    const group = [
      "Needs attention",
      "Potentially in flight",
      "Recent outcomes",
    ];
    const order = group.indexOf(a.group) - group.indexOf(b.group);
    if (order) return order;
    if (a.group === "Needs attention" && a.priority !== b.priority)
      return a.priority - b.priority;
    if (a.group === "Recent outcomes") {
      const left = Date.parse(a.executionTimestamp ?? "");
      const right = Date.parse(b.executionTimestamp ?? "");
      if (Number.isFinite(left) !== Number.isFinite(right))
        return Number.isFinite(left) ? -1 : 1;
      if (Number.isFinite(left) && left !== right) return right - left;
    }
    return a.taskId.localeCompare(b.taskId);
  });
  const result = {
    observedAt: new Date().toISOString(),
    stateDirectory: directory,
    requestedTaskId: options.taskId ?? null,
    complete: errors.length === 0,
    errors,
    leases,
    tasks,
  };
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  return errors.length ? 1 : 0;
}

function parse(args: string[]) {
  const options: StatusOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" && !options.json) options.json = true;
    else if (
      (arg === "--state-dir" || arg === "--task-id") &&
      args[i + 1] &&
      !args[i + 1]!.startsWith("--")
    ) {
      const key = arg === "--state-dir" ? "stateDir" : "taskId";
      if (options[key]) throw new Error();
      options[key] = args[++i];
    } else throw new Error();
  }
  return options;
}

async function readJson(
  path: string,
  errors: StatusError[],
  scope: string,
  digests?: Map<string, string>,
): Promise<InspectedState | null> {
  try {
    const text = await readFile(path, "utf8");
    digests?.set(path, contentDigest(text));
    const value: unknown = JSON.parse(text);
    if (!isInspectedState(value)) throw new Error();
    return value;
  } catch (error) {
    if (!isMissing(error))
      errors.push({
        scope,
        path,
        message: "Cannot read or parse existing evidence",
      });
    return null;
  }
}

function printHuman(result: StatusResult) {
  if (!result.complete)
    console.log("INCOMPLETE inspection; results may be missing.");
  for (const error of result.errors)
    console.log(`${error.scope}: ${error.message} (${error.path})`);
  for (const lease of result.leases)
    console.log(
      `Lease ${lease.path}: task ${lease.taskId ?? "unknown"}, pid ${lease.pid ?? "unknown"}${lease.cleanupError ? `; ${lease.cleanupError}` : ""}`,
    );
  if (!result.tasks.length && result.complete)
    console.log(
      result.requestedTaskId
        ? `No local task matches ${result.requestedTaskId}.`
        : "No local state.",
    );
  for (const group of [
    "Needs attention",
    "Potentially in flight",
    "Recent outcomes",
  ]) {
    const entries = result.tasks.filter((task) => task.group === group);
    if (!entries.length) continue;
    console.log(`\n${group}:`);
    const shown = group === "Recent outcomes" ? entries.slice(0, 10) : entries;
    for (const task of shown) {
      console.log(
        `  ${task.taskId} (run ${task.runId ?? "unknown"}; outcome ${task.saved.outcome ?? "unknown"}; time ${task.executionTimestamp ?? "unknown"})`,
      );
      const showOwnership =
        result.requestedTaskId ||
        task.group === "Potentially in flight" ||
        task.reasons.includes(
          "Nonterminal ownership is uncertain or contradictory",
        ) ||
        task.ownership.confidence === "contradictory";
      console.log(
        `    ${task.reasons.join("; ")}${showOwnership ? `; ownership ${task.ownership.confidence}: ${task.ownership.reasons.join("; ")}` : ""}`,
      );
      console.log(
        `    State: ${task.statePath}\n    Inspect: ${task.drilldown}`,
      );
      const {
        candidateIssues,
        candidateFilingError,
        reviewIssueClosed,
        reviewCloseError,
      } = task.saved;
      if (candidateIssues)
        console.log(
          `    Candidate issues: ${(candidateIssues as { number?: number; title?: string }[]).map(({ number, title }) => `${number ? `#${number}` : "not filed"} "${title}"`).join(", ") || "none"}`,
        );
      if (reviewIssueClosed !== undefined)
        console.log(
          `    Review issue: ${reviewIssueClosed ? "closed" : "open"}`,
        );
      if (candidateFilingError) console.log(`    ${candidateFilingError}`);
      if (reviewCloseError) console.log(`    ${reviewCloseError}`);
      if (task.suggestedAbandon)
        console.log(
          `    Inspect and stop the coordinator, its descendants and sandbox work first.\n    Abandon: ${task.suggestedAbandon.command}`,
        );
      if (task.operatorAbandonment) {
        const decision = task.operatorAbandonment;
        console.log(
          `    Operator abandoned this execution at ${decision.at ?? "unknown time"} (reason: ${decision.reason ?? "unknown"}; evidence: ${decision.evidence ?? "unknown"}; prior outcome ${decision.priorOutcome ?? "unknown"}, prior phase ${decision.priorPhase ?? "unknown"}); the saved outcome is retained and this decision is not proof that processes or cleanup stopped`,
        );
      }
      if (result.requestedTaskId) {
        console.log(`    Content digest: ${task.contentDigest ?? "unknown"}`);
        console.log(
          `    Phase: ${task.saved.phase ?? "unknown"}; activity: ${task.activity ? `at ${task.activity.at} (${task.activity.source})` : "unknown"}`,
        );
        for (const evidence of task.evidencePaths)
          console.log(
            `    Evidence: ${evidence.path} (${evidence.limitation})`,
          );
        for (const [name, assessment] of Object.entries(task.prerequisites))
          console.log(
            `    ${name}: ${assessment.assessment} (source ${assessment.path ?? "none"}; ${assessment.limitation})`,
          );
      }
    }
    if (entries.length > shown.length)
      console.log(
        `  ${entries.length - shown.length} recent outcomes omitted.`,
      );
  }
}
