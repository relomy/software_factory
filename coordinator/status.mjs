import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defaultStateDirectory, operatorAbandonment } from "./engine.mjs";
import { contentDigest, REASON_PLACEHOLDER } from "./abandon.mjs";
import {
  TERMINAL_STATUSES,
  executionRun,
  ambiguousExecutionRun,
  TASK_ID,
} from "./execution-run.mjs";
import { recordResolved } from "./activity.mjs";
import { quote } from "./ended-run-text.mjs";

const human = new Set(["needs-human", "human-review"]);

export async function runStatusCommand(args, dependencies = {}) {
  let options;
  try {
    options = parse(args);
  } catch {
    console.error(
      "Usage: node coordinator/cli.mjs status [--state-dir <path>] [--task-id <id>] [--json]"
    );
    return 2;
  }
  const directory = resolve(options.stateDir ?? defaultStateDirectory());
  const errors = [];
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error?.code !== "ENOENT")
      errors.push({
        scope: "state directory",
        path: directory,
        message: "Cannot read state directory",
      });
    names = [];
  }
  const leasePath = join(directory, "active-task.lock");
  const digests = new Map();
  const lease = await readJson(leasePath, errors, "lease");
  const leaseErrors = errors.filter((error) => error.scope === "lease");
  const tasks = [];
  for (const name of names
    .filter(
      (item) =>
        item.endsWith(".json") &&
        (!options.taskId || item === `${options.taskId}.json`)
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
        digest: digests.get(path),
        directory,
        lease,
        leaseErrors,
        errors,
        observe: dependencies.observeProcess,
      })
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
    tasks,
  };
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  return errors.length ? 1 : 0;
}

function parse(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" && !options.json) options.json = true;
    else if (
      (arg === "--state-dir" || arg === "--task-id") &&
      args[i + 1] &&
      !args[i + 1].startsWith("--")
    ) {
      const key = arg === "--state-dir" ? "stateDir" : "taskId";
      if (options[key]) throw new Error();
      options[key] = args[++i];
    } else throw new Error();
  }
  return options;
}

async function readJson(path, errors, scope, digests) {
  try {
    const text = await readFile(path, "utf8");
    digests?.set(path, contentDigest(text));
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    return value;
  } catch (error) {
    if (error?.code !== "ENOENT")
      errors.push({
        scope,
        path,
        message: "Cannot read or parse existing evidence",
      });
    return null;
  }
}

async function inspect({
  state,
  taskId,
  path,
  digest,
  directory,
  lease,
  leaseErrors,
  errors,
  observe,
}) {
  const before = errors.length;
  const isExplore = state.kind === "explore";
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const { runId, provenance } = executionRun(state, taskId);
  const lifecyclePath = join(
    directory,
    "diagnostics",
    taskId,
    "coordinator-lifecycle.jsonl"
  );
  let records = [];
  let lifecycleExists = false;
  try {
    const content = await readFile(lifecyclePath, "utf8");
    lifecycleExists = true;
    for (const line of content
      .split("\n")
      .filter((recordLine) => recordLine.trim())) {
      try {
        records.push(JSON.parse(line));
      } catch {
        errors.push({
          scope: "diagnostics",
          path: lifecyclePath,
          message: "Cannot parse existing evidence line",
        });
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT")
      errors.push({
        scope: "diagnostics",
        path: lifecyclePath,
        message: "Cannot read or parse existing evidence",
      });
  }
  const selected = records.filter(
    (record) => record?.taskId === taskId && record?.runId === runId && runId
  );
  const starts = selected.filter((record) => record.event === "run-started");
  const start = starts.length === 1 ? starts[0] : null;
  const activity = selected
    .filter(
      (record) =>
        typeof record.at === "string" && Number.isFinite(Date.parse(record.at))
    )
    .at(-1);
  const evidencePaths = [
    {
      path,
      limitation:
        "Presence does not establish integrity or recovery eligibility",
    },
  ];
  if (lifecycleExists)
    evidencePaths.push({
      path: lifecyclePath,
      limitation: "Recorded events are not a heartbeat",
    });
  for (const entry of Array.isArray(state.history) ? state.history : [])
    for (const item of Array.isArray(entry?.evidence) ? entry.evidence : []) {
      if (typeof item?.path !== "string") continue;
      const candidate = resolve(directory, item.path);
      if (!candidate.startsWith(`${directory}/`)) continue;
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: inspect one saved record or evidence path at a time.
        await stat(candidate);
        evidencePaths.push({
          path: candidate,
          limitation:
            "Presence does not establish integrity or recovery eligibility",
        });
      } catch (error) {
        if (error?.code !== "ENOENT")
          errors.push({
            scope: "evidence",
            path: candidate,
            message: "Cannot inspect existing evidence",
          });
      }
    }
  let confidence = "unknown";
  const ownershipReasons = [];
  if (!runId)
    ownershipReasons.push("Latest execution cannot be uniquely correlated");
  if (!start)
    ownershipReasons.push(
      "Correlated process start evidence is missing or ambiguous"
    );
  if (!lease || lease.taskId !== taskId)
    ownershipReasons.push("Matching lease is unavailable");
  if (start && lease?.taskId === taskId) {
    if (start.pid !== lease.pid) {
      confidence = "contradictory";
      ownershipReasons.push(
        "Lease and diagnostics identify different processes"
      );
    } else if (Number.isInteger(lease.pid) && lease.pid > 0) {
      const observation = await observe(lease.pid);
      const processStart = Date.parse(observation?.startedAt ?? "");
      const eventStart = Date.parse(start.at ?? "");
      const leaseTime = Date.parse(lease.acquiredAt ?? "");
      if (observation?.exists !== true)
        ownershipReasons.push(
          observation?.exists === false
            ? "Recorded process is not observed"
            : "Process existence cannot be corroborated"
        );
      else if (
        Number.isFinite(processStart) &&
        Number.isFinite(eventStart) &&
        Number.isFinite(leaseTime)
      ) {
        if (processStart <= eventStart && eventStart <= leaseTime) {
          confidence = "corroborated";
          ownershipReasons.push(
            "Process start, lease and correlated diagnostics agree"
          );
        } else {
          confidence = "contradictory";
          ownershipReasons.push(
            "Process start time conflicts with recorded execution"
          );
        }
      } else ownershipReasons.push("Process start time cannot be corroborated");
    }
  }
  if (
    selected.some((record) =>
      ["run-ended", "process-exit"].includes(record.event)
    ) &&
    state.status === "running"
  ) {
    confidence = "contradictory";
    ownershipReasons.push(
      "Correlated diagnostics record an end for the nonterminal execution"
    );
  }
  const isTerminal = isExplore
    ? state.terminationReason !== null && state.terminationReason !== undefined
    : TERMINAL_STATUSES.has(state.status);
  const reasons = [];
  if (human.has(state.status))
    reasons.push("Saved outcome requires human action");
  if (
    (!isTerminal || (isExplore && !recordResolved(state))) &&
    confidence !== "corroborated"
  )
    reasons.push("Nonterminal ownership is uncertain or contradictory");
  if (isTerminal && confidence === "contradictory")
    reasons.push("Recorded process identity is contradictory");
  if (errors.length > before || leaseErrors.length)
    reasons.push("Inspection is incomplete for this task");
  const group = reasons.length
    ? "Needs attention"
    : !isTerminal
      ? "Potentially in flight"
      : "Recent outcomes";
  const timestamp =
    start?.at ?? (ids.length <= 1 ? state.startedAt : null) ?? null;
  const eligible =
    group === "Needs attention" &&
    TASK_ID.test(taskId) &&
    !ambiguousExecutionRun(state, taskId) &&
    !recordResolved(state) &&
    !operatorAbandonment(state) &&
    !state.events?.some?.((event) => event?.type === "operator-abandoned") &&
    (isExplore
      ? state.runId === taskId &&
        (state.terminationReason === null ||
          typeof state.terminationReason === "string")
      : state.kind === undefined && state.status === "running");
  const args = [
    "abandon",
    "--state-dir",
    directory,
    "--task-id",
    taskId,
    "--reason",
    REASON_PLACEHOLDER,
    "--attest-stopped",
    "--expected-digest",
    digest,
    ...(runId ? ["--expected-run-id", runId] : []),
  ];
  const present = (condition, limitation) => ({
    assessment: condition ? "present" : "missing",
    path,
    limitation,
  });
  const prerequisites = {
    savedState: present(true, "Presence does not establish integrity"),
    savedChecksFailure: present(
      state.status === "checks-failed",
      "Saved outcome only"
    ),
    failedCheckAttempt: Array.isArray(state.history)
      ? present(
          state.history.at(-1)?.phase === "checks" &&
            state.history.at(-1)?.status === "completed" &&
            state.history.at(-1)?.result?.result === "failed",
          "Last saved phase only"
        )
      : {
          assessment: "cannot assess",
          path,
          limitation: "Phase history is unavailable",
        },
    savedHead: present(
      typeof state.currentHead === "string" && state.currentHead.length > 0,
      "Object availability is not checked"
    ),
    taskIdentity: present(
      Boolean(state.inputIdentity),
      "Matching the supplied task requires further assessment"
    ),
    coordinatorIdentity: present(
      Boolean(state.coordinatorIdentity),
      "Current coordinator identity is not checked"
    ),
    executionConfiguration: present(
      Boolean(state.executionConfig),
      "Current configuration is not checked"
    ),
    repositoryIntegrity: {
      assessment: "cannot assess",
      path: null,
      limitation: "Repository scans are not performed",
    },
  };
  return {
    taskId,
    runId,
    runProvenance: provenance,
    contentDigest: digest ?? null,
    ...(eligible
      ? {
          suggestedAbandon: {
            args,
            command: `node coordinator/cli.mjs ${args.map(quote).join(" ")}`,
          },
        }
      : {}),
    operatorAbandonment: abandonmentView(state),
    saved: {
      outcome: state.status ?? state.investigationOutcome ?? null,
      phase: state.currentPhase ?? null,
      ...(isExplore
        ? { terminationReason: state.terminationReason ?? null }
        : {}),
    },
    group,
    priority: human.has(state.status)
      ? 0
      : !isTerminal && confidence !== "corroborated"
        ? 1
        : 2,
    reasons: reasons.length
      ? reasons
      : [
          group === "Recent outcomes"
            ? "Saved terminal outcome"
            : "Ownership is corroborated",
        ],
    statePath: path,
    drilldown: `node coordinator/cli.mjs status --state-dir ${quote(directory)} --task-id ${quote(taskId)}`,
    executionTimestamp: timestamp,
    ownership: { confidence, reasons: ownershipReasons },
    activity: activity ? { at: activity.at, source: lifecyclePath } : null,
    evidencePaths,
    prerequisites,
    errors: [...leaseErrors, ...errors.slice(before)],
  };
}

// The operator's decision as saved, shown beside (never instead of) the original outcome.
function abandonmentView(state) {
  const event = operatorAbandonment(state);
  if (!event) return null;
  return {
    at: event.at ?? null,
    reason: event.reason ?? null,
    evidence: event.attestation?.evidence ?? null,
    priorOutcome: event.prior?.outcome ?? null,
    priorPhase: event.prior?.phase ?? null,
    priorError: event.prior?.error ?? null,
    limitation:
      "The operator's decision; it does not prove the processes stopped or cleanup succeeded",
  };
}

function printHuman(result) {
  if (!result.complete)
    console.log("INCOMPLETE inspection; results may be missing.");
  for (const error of result.errors)
    console.log(`${error.scope}: ${error.message} (${error.path})`);
  if (!result.tasks.length && result.complete)
    console.log(
      result.requestedTaskId
        ? `No local task matches ${result.requestedTaskId}.`
        : "No local state."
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
        `  ${task.taskId} (run ${task.runId ?? "unknown"}; outcome ${task.saved.outcome ?? "unknown"}; time ${task.executionTimestamp ?? "unknown"})`
      );
      const showOwnership =
        result.requestedTaskId ||
        task.group === "Potentially in flight" ||
        task.reasons.includes(
          "Nonterminal ownership is uncertain or contradictory"
        ) ||
        task.ownership.confidence === "contradictory";
      console.log(
        `    ${task.reasons.join("; ")}${showOwnership ? `; ownership ${task.ownership.confidence}: ${task.ownership.reasons.join("; ")}` : ""}`
      );
      console.log(
        `    State: ${task.statePath}\n    Inspect: ${task.drilldown}`
      );
      if (task.suggestedAbandon)
        console.log(
          `    Inspect and stop the coordinator, its descendants and sandbox work first.\n    Abandon: ${task.suggestedAbandon.command}`
        );
      if (task.operatorAbandonment) {
        const decision = task.operatorAbandonment;
        console.log(
          `    Operator abandoned this execution at ${decision.at ?? "unknown time"} (reason: ${decision.reason ?? "unknown"}; evidence: ${decision.evidence ?? "unknown"}; prior outcome ${decision.priorOutcome ?? "unknown"}, prior phase ${decision.priorPhase ?? "unknown"}); the saved outcome is retained and this decision is not proof that processes or cleanup stopped`
        );
      }
      if (result.requestedTaskId) {
        console.log(`    Content digest: ${task.contentDigest ?? "unknown"}`);
        console.log(
          `    Phase: ${task.saved.phase ?? "unknown"}; activity: ${task.activity ? `at ${task.activity.at} (${task.activity.source})` : "unknown"}`
        );
        for (const evidence of task.evidencePaths)
          console.log(
            `    Evidence: ${evidence.path} (${evidence.limitation})`
          );
        for (const [name, assessment] of Object.entries(task.prerequisites))
          console.log(
            `    ${name}: ${assessment.assessment} (source ${assessment.path ?? "none"}; ${assessment.limitation})`
          );
      }
    }
    if (entries.length > shown.length)
      console.log(
        `  ${entries.length - shown.length} recent outcomes omitted.`
      );
  }
}
