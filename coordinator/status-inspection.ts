import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { operatorAbandonment } from "./recovery-classification.ts";
import type { RecoveryState } from "./recovery-classification.ts";
import { REASON_PLACEHOLDER } from "./abandon.ts";
import {
  executionRun,
  ambiguousExecutionRun,
  TASK_ID,
} from "./execution-run.ts";
import {
  recordResolved,
  recordTerminated,
  updateBranchEnded,
  updateBranchNeedsOwner,
} from "./saved-record-end.ts";
import { shellQuote } from "./shell-quote.ts";
import { assessOwnership } from "./status-ownership.ts";
import { outcomeFacts, readRunOutcome } from "./run-outcome-read.ts";
import { isMissing } from "./missing-file.ts";
import { isRecord } from "./json-record.ts";

/** The fields of a saved record that `inspect` reads; every one is checked before it is used. */
export interface InspectedState extends Omit<
  RecoveryState,
  "history" | "report"
> {
  taskId?: string;
  kind?: string;
  runId?: unknown;
  diagnosticsRunIds?: unknown;
  startedAt?: string | null;
  terminationReason?: string | null;
  candidateIssues?: unknown;
  candidateFilingError?: unknown;
  reviewIssueClosed?: unknown;
  reviewCloseError?: unknown;
  investigationOutcome?: string;
  updateBranch?: { outcome?: unknown } | null;
  currentPhase?: string;
  inputIdentity?: unknown;
  coordinatorIdentity?: unknown;
  executionConfig?: unknown;
  history?: {
    phase?: string;
    status?: string;
    result?: { result?: string };
    evidence?: { path?: unknown }[];
  }[];
}

const isOptionalString = (value: unknown) =>
  value === undefined || typeof value === "string";

/** Whether a parsed saved record is an object whose fields `inspect` reads are of the type it expects: the text fields strings, the lists arrays, the nested records objects. A missing field passes (an older record lacks it); a nested object's own fields are checked where `inspect` uses them. Writers: `persist` in run-persistence.ts (the engine's `PersistedState`) and explore.ts (an Explore run's record), both through save-record.ts; abandon.ts adds the operator event. */
export function isInspectedState(value: unknown): value is InspectedState {
  return (
    isRecord(value) &&
    [
      "taskId",
      "kind",
      "status",
      "failedPhase",
      "currentHead",
      "investigationOutcome",
      "currentPhase",
    ].every((key) => isOptionalString(value[key])) &&
    (value.startedAt === undefined ||
      value.startedAt === null ||
      typeof value.startedAt === "string") &&
    (value.terminationReason === undefined ||
      value.terminationReason === null ||
      typeof value.terminationReason === "string") &&
    (value.events === undefined || Array.isArray(value.events)) &&
    (value.history === undefined || Array.isArray(value.history)) &&
    ["runRepository", "publication"].every(
      (key) => value[key] === undefined || isRecord(value[key]),
    ) &&
    (value.updateBranch === undefined ||
      value.updateBranch === null ||
      isRecord(value.updateBranch))
  );
}

interface InspectionRequest {
  state: InspectedState;
  taskId: string;
  path: string;
  digest: string;
  directory: string;
  lease?: Parameters<typeof assessOwnership>[0]["lease"];
  leaseErrors: unknown[];
  errors: unknown[];
  observe: Parameters<typeof assessOwnership>[0]["observe"];
}

export async function inspect({
  state,
  taskId,
  path,
  digest,
  directory,
  lease,
  leaseErrors,
  errors,
  observe,
}: InspectionRequest) {
  const before = errors.length;
  const isExplore = state.kind === "explore";
  // An `update-branch` record has no engine status: its outcome says whether it needs the owner.
  const { awaitsHuman } = updateBranchEnded(state)
    ? { awaitsHuman: updateBranchNeedsOwner(state) }
    : outcomeFacts(readRunOutcome(state));
  const ids = Array.isArray(state.diagnosticsRunIds)
    ? state.diagnosticsRunIds
    : [];
  const { runId, provenance } = executionRun(state, taskId);
  const lifecyclePath = join(
    directory,
    "diagnostics",
    taskId,
    "coordinator-lifecycle.jsonl",
  );
  let records: {
    taskId?: unknown;
    runId?: unknown;
    event?: string;
    at?: string;
  }[] = [];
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
    if (!isMissing(error))
      errors.push({
        scope: "diagnostics",
        path: lifecyclePath,
        message: "Cannot read or parse existing evidence",
      });
  }
  const selected = records.filter(
    (record) => record?.taskId === taskId && record?.runId === runId && runId,
  );
  const starts = selected.filter((record) => record.event === "run-started");
  const start = starts.length === 1 ? starts[0] : null;
  const activity = selected
    .filter(
      (record) =>
        typeof record.at === "string" && Number.isFinite(Date.parse(record.at)),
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
        if (!isMissing(error))
          errors.push({
            scope: "evidence",
            path: candidate,
            message: "Cannot inspect existing evidence",
          });
      }
    }
  const ownership = await assessOwnership({
    taskId,
    runId,
    start,
    selected,
    lease,
    status: state.status,
    observe,
  });
  const isTerminal = recordTerminated(state);
  const reasons = [];
  if (awaitsHuman) reasons.push("Saved outcome requires human action");
  if (
    (!isTerminal || (isExplore && !recordResolved(state))) &&
    ownership.confidence !== "corroborated"
  )
    reasons.push("Nonterminal ownership is uncertain or contradictory");
  if (isTerminal && ownership.confidence === "contradictory")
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
      : (state.kind === undefined || state.kind === "update-branch") &&
        state.status === "running");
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
  const present = (condition: boolean, limitation: string) => ({
    assessment: condition ? "present" : "missing",
    path,
    limitation,
  });
  const prerequisites = {
    savedState: present(true, "Presence does not establish integrity"),
    savedChecksFailure: present(
      state.status === "checks-failed",
      "Saved outcome only",
    ),
    failedCheckAttempt: Array.isArray(state.history)
      ? present(
          state.history.at(-1)?.phase === "checks" &&
            state.history.at(-1)?.status === "completed" &&
            state.history.at(-1)?.result?.result === "failed",
          "Last saved phase only",
        )
      : {
          assessment: "cannot assess",
          path,
          limitation: "Phase history is unavailable",
        },
    savedHead: present(
      typeof state.currentHead === "string" && state.currentHead.length > 0,
      "Object availability is not checked",
    ),
    taskIdentity: present(
      Boolean(state.inputIdentity),
      "Matching the supplied task requires further assessment",
    ),
    coordinatorIdentity: present(
      Boolean(state.coordinatorIdentity),
      "Current coordinator identity is not checked",
    ),
    executionConfiguration: present(
      Boolean(state.executionConfig),
      "Current configuration is not checked",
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
            command: `node coordinator/cli.ts ${args.map(shellQuote).join(" ")}`,
          },
        }
      : {}),
    operatorAbandonment: abandonmentView(state),
    saved: {
      outcome:
        state.status ??
        state.investigationOutcome ??
        (updateBranchEnded(state) ? state.updateBranch?.outcome : null) ??
        null,
      phase: state.currentPhase ?? null,
      ...(isExplore
        ? {
            terminationReason: state.terminationReason ?? null,
            candidateIssues: state.candidateIssues,
            candidateFilingError: state.candidateFilingError,
            reviewIssueClosed: state.reviewIssueClosed,
            reviewCloseError: state.reviewCloseError,
          }
        : {}),
    },
    group,
    priority: awaitsHuman
      ? 0
      : !isTerminal && ownership.confidence !== "corroborated"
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
    drilldown: `node coordinator/cli.ts status --state-dir ${shellQuote(directory)} --task-id ${shellQuote(taskId)}`,
    executionTimestamp: timestamp,
    ownership,
    activity: activity ? { at: activity.at, source: lifecyclePath } : null,
    evidencePaths,
    prerequisites,
    errors: [...leaseErrors, ...errors.slice(before)],
  };
}

// The operator's decision as saved, shown beside (never instead of) the original outcome.
function abandonmentView(state: InspectedState) {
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
