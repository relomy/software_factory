import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { saveRecordAtomically } from "./save-record.ts";

/** The fields `persist` reads and writes on a run state. */
interface PersistedState {
  runRepository?: { currentHead?: string } | null;
  currentHead?: string;
}

/** Any value a phase can hand back as evidence. */
interface EvidenceObject {
  [key: string]: unknown;
}

type EvidenceValue =
  | EvidenceObject
  | string
  | number
  | boolean
  | bigint
  | symbol
  | (() => unknown)
  | null
  | undefined;

// `& object` lets a state that shares no optional field with PersistedState (a weak type) through.
export async function persist(
  path: string,
  state: PersistedState & object,
): Promise<void> {
  // The recorded repository head follows the run's head, so a saved run can be reopened at it.
  if (state.runRepository && state.currentHead)
    state.runRepository.currentHead = state.currentHead;
  await saveRecordAtomically(path, `${JSON.stringify(state, null, 2)}\n`);
}

export async function writePhaseEvidence(
  stateDirectory: string,
  taskId: string,
  phase: string,
  attempt: number,
  evidence: EvidenceValue,
): Promise<{ path: string; capturedAt: string }> {
  const directory = join(stateDirectory, "evidence", taskId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const filename = `${phase}-attempt-${String(attempt).padStart(3, "0")}-${randomUUID()}.json`;
  const path = join(directory, filename);
  const artifact = serializeEvidence(evidence);
  await writeFile(
    path,
    `${JSON.stringify({ format: "software-factory-phase-evidence/v1", ...artifact }, null, 2)}\n`,
    {
      mode: 0o600,
      flag: "wx",
    },
  );
  return {
    path: `evidence/${taskId}/${filename}`,
    capturedAt: new Date().toISOString(),
  };
}

function serializeEvidence(value: EvidenceValue): EvidenceObject {
  const seen = new WeakMap<object, number>();
  let nextReference = 1;
  let visited = 0;
  const encode = (item: EvidenceValue, depth = 0): unknown => {
    if (item === undefined) return { $type: "undefined" };
    if (item === null || typeof item === "string" || typeof item === "boolean")
      return item;
    if (typeof item === "number")
      return Number.isFinite(item)
        ? item
        : { $type: "number", value: String(item) };
    if (typeof item === "bigint")
      return { $type: "bigint", value: String(item) };
    if (typeof item === "symbol")
      return { $type: "symbol", description: item.description ?? null };
    if (typeof item === "function")
      return { $type: "function", name: item.name || null };
    if (depth >= 32) return { $type: "depth-limit" };
    if (++visited > 100000) return { $type: "node-limit" };
    if (seen.has(item))
      return { $type: "circular-reference", reference: seen.get(item) };
    const reference = nextReference++;
    seen.set(item, reference);
    if (item instanceof Error) {
      const fields = new Map<string, unknown>();
      for (const key of Reflect.ownKeys(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        const field =
          typeof key === "string" ? key : `[symbol:${key.description ?? ""}]`;
        fields.set(
          field,
          descriptor && "value" in descriptor
            ? encode(descriptor.value, depth + 1)
            : {
                $type: "accessor",
                enumerable: Boolean(descriptor?.enumerable),
              },
        );
      }
      for (const key of ["name", "message", "stack", "cause"]) {
        if (!fields.has(key) && key in item)
          fields.set(
            key,
            encode(
              (item as Error & Record<string, EvidenceValue>)[key],
              depth + 1,
            ),
          );
      }
      return { $type: "Error", reference, fields: Object.fromEntries(fields) };
    }
    if (item instanceof Date)
      return {
        $type: "Date",
        value: Number.isNaN(item.valueOf()) ? "invalid" : item.toISOString(),
      };
    if (Array.isArray(item))
      return item.map((child) => encode(child, depth + 1));
    const fields = new Map<string, unknown>();
    for (const key of Reflect.ownKeys(item)) {
      if (typeof key !== "string") continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor?.enumerable) continue;
      fields.set(
        key,
        descriptor && "value" in descriptor
          ? encode(descriptor.value, depth + 1)
          : { $type: "accessor", enumerable: true },
      );
    }
    return Object.fromEntries(fields);
  };
  return encode(value) as EvidenceObject;
}
