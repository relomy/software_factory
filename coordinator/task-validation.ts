import { TASK_ID } from "./execution-run.ts";

type JsonScalar = string | number | boolean | null;

/** A parsed task file: any JSON value until `validateTask` accepts it. */
export type TaskJson =
  | { id?: unknown; input?: JsonScalar | { head?: unknown } }
  | JsonScalar
  | undefined;

export function validateTask(
  task: TaskJson,
  { headOptional = false }: { headOptional?: boolean } = {},
) {
  if (!task || typeof task !== "object")
    throw new Error("Task must be a JSON object");
  if (typeof task.id !== "string" || !TASK_ID.test(task.id)) {
    throw new Error(
      "Task id must contain 1–64 lowercase letters, digits, or hyphens",
    );
  }
  if (!task.input || typeof task.input !== "object")
    throw new Error("Task input identity is required");
  if (!headOptional) requireHead(task.input.head, "input head");
}

export function requireHead(value: unknown, name: string) {
  if (
    typeof value !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  ) {
    throw new Error(
      `${name} must be a full 40- or 64-character lowercase Git object id`,
    );
  }
  return value;
}
