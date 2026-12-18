interface OwnershipLease {
  taskId?: string;
  pid?: number;
  acquiredAt?: string;
}

interface OwnershipStart {
  pid?: number;
  at?: string;
}

interface OwnershipObservation {
  exists?: boolean | null;
  startedAt?: string | null;
}

type Observed = OwnershipObservation | null | undefined;

interface OwnershipFacts {
  taskId?: string;
  runId?: string | null;
  start?: OwnershipStart | null;
  selected: { event?: string }[];
  lease?: OwnershipLease | null;
  status?: string;
  observe: (pid: number) => Observed | Promise<Observed>;
}

export async function assessOwnership({
  taskId,
  runId,
  start,
  selected,
  lease,
  status,
  observe,
}: OwnershipFacts) {
  let confidence = "unknown";
  const reasons: string[] = [];
  if (!runId) reasons.push("Latest execution cannot be uniquely correlated");
  if (!start)
    reasons.push("Correlated process start evidence is missing or ambiguous");
  if (!lease || lease.taskId !== taskId)
    reasons.push("Matching lease is unavailable");
  if (start && lease?.taskId === taskId) {
    if (start.pid !== lease!.pid) {
      confidence = "contradictory";
      reasons.push("Lease and diagnostics identify different processes");
    } else if (Number.isInteger(lease!.pid) && lease!.pid! > 0) {
      const observation = await observe(lease!.pid!);
      const processStart = Date.parse(observation?.startedAt ?? "");
      const eventStart = Date.parse(start.at ?? "");
      const leaseTime = Date.parse(lease!.acquiredAt ?? "");
      if (observation?.exists !== true)
        reasons.push(
          observation?.exists === false
            ? "Recorded process is not observed"
            : "Process existence cannot be corroborated",
        );
      else if (
        Number.isFinite(processStart) &&
        Number.isFinite(eventStart) &&
        Number.isFinite(leaseTime)
      ) {
        if (processStart <= eventStart && eventStart <= leaseTime) {
          confidence = "corroborated";
          reasons.push("Process start, lease and correlated diagnostics agree");
        } else {
          confidence = "contradictory";
          reasons.push("Process start time conflicts with recorded execution");
        }
      } else reasons.push("Process start time cannot be corroborated");
    }
  }
  if (
    selected.some((record) =>
      ["run-ended", "process-exit"].includes(record.event!),
    ) &&
    status === "running"
  ) {
    confidence = "contradictory";
    reasons.push(
      "Correlated diagnostics record an end for the nonterminal execution",
    );
  }
  return { confidence, reasons };
}
