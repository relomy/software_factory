// What Explore knows of a linked reference without reading its text: its URL and its state stub, as closed values only.
// Shared by the adapter (`explore/github.ts`), the loader (`explore-context.ts`) and the fixtures.

/** A linked reference's response that is not the closed values the stub needs. */
export class UnreadableReferenceError extends Error {}

export const STATE_REASONS = [
  "completed",
  "not_planned",
  "reopened",
  "duplicate",
] as const;

/** The state of a same-repository issue or PR as closed values only: no title, body or other author text. */
export interface ReferenceState {
  number: number;
  kind: "issue" | "pr";
  state: "open" | "closed";
  stateReason?: (typeof STATE_REASONS)[number];
  merged?: boolean;
  closedAt?: string;
}

/** The stub rebuilt from `value` when every field is a closed value, else `undefined`: nothing else is copied. */
export function parseReferenceState(
  value: unknown,
): ReferenceState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const { number, kind, state, stateReason, merged, closedAt } =
    value as Record<string, unknown>;
  if (!Number.isSafeInteger(number) || (number as number) < 1) return undefined;
  if (kind !== "issue" && kind !== "pr") return undefined;
  if (state !== "open" && state !== "closed") return undefined;
  if (
    stateReason !== undefined &&
    !STATE_REASONS.includes(stateReason as (typeof STATE_REASONS)[number])
  )
    return undefined;
  if (merged !== undefined && typeof merged !== "boolean") return undefined;
  if (
    closedAt !== undefined &&
    !(typeof closedAt === "string" && /^\d{4}-\d\d-\d\d$/u.test(closedAt))
  )
    return undefined;
  return {
    number: number as number,
    kind,
    state,
    ...(stateReason === undefined
      ? {}
      : { stateReason: stateReason as (typeof STATE_REASONS)[number] }),
    ...(merged === undefined ? {} : { merged }),
    ...(closedAt === undefined ? {} : { closedAt: closedAt as string }),
  };
}

/** The repository and number of a `https://github.com/<owner>/<repo>/issues/N` URL, else `undefined`. */
export function parseIssueUrl(url: string) {
  const match =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d{1,9})$/u.exec(url);
  return match ? { target: match[1]!, number: match[2]! } : undefined;
}
