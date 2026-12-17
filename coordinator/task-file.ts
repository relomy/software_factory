// A task file, checked where it is read. `validateTask` keeps the refusals every task has always met (and runs first, so
// their messages and order are unchanged); this adds the type: what the engine reads from a task is parsed here or it is
// `unknown`. The file's other fields (`outcomes` in a fixture, `input.sourceIssue`, `input.linkedContext`) are kept as the
// file has them, so nothing downstream sees a different task.
import { fields, ShapeError, text, type Fields } from "./shape-parsers.ts";
import { validateTask } from "./task-validation.ts";
import type { TaskJson } from "./task-validation.ts";

/** A task as `parseTaskFile` checks it. */
export type TaskFile = Fields & {
  id: string;
  title?: string;
  request?: string;
  input: Fields & { head?: string; comments?: unknown };
};

// `null` reads as absent for `title` and `request` (every reader uses `??`); any other non-string is refused.
function optionalText(value: unknown, at: string) {
  return value === undefined || value === null ? undefined : text(value, at);
}

/**
 * Checks a parsed task file and returns it typed. Refuses what `validateTask` refuses, then a `title`, `request` or
 * `input.head` that is present but not a string (`input.head` is only required when `headOptional` is false).
 */
export function parseTaskFile(
  value: unknown,
  { headOptional }: { headOptional: boolean },
): TaskFile {
  validateTask(value as TaskJson, { headOptional });
  try {
    const task = fields(value, "task");
    const { title, request, input: rawInput, ...rest } = task;
    const input = fields(rawInput, "input");
    const { head, ...restInput } = input;
    const parsedTitle = optionalText(title, "title");
    const parsedRequest = optionalText(request, "request");
    const parsedHead = optionalText(head, "input.head");
    return {
      ...rest,
      id: text(task.id, "id"),
      ...(parsedTitle === undefined ? {} : { title: parsedTitle }),
      ...(parsedRequest === undefined ? {} : { request: parsedRequest }),
      input: {
        ...restInput,
        ...(parsedHead === undefined ? {} : { head: parsedHead }),
      },
    };
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    throw new Error(`Task file is not valid: ${error.message}`, {
      cause: error,
    });
  }
}
