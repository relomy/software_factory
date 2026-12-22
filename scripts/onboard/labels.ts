// The labels the factory relies on, and what onboarding does with them. One table defines each label's name, colour
// and description; onboarding ensures them: a missing label is created, a drifted colour or description is updated,
// and a label outside the table is never touched.
import type { Gh } from "../onboard.ts";
import { api } from "./gh-api.ts";

export interface LabelSpec {
  name: string;
  /** Six hex digits, lowercase, without the leading `#`. */
  color: string;
  description: string;
}

/** What a label needs: created whole, or updated in the fields that drifted. */
export type LabelChange = LabelSpec & {
  action: "create" | "update";
  /** The drifted fields of an update, in report order. */
  drift: ("colour" | "description")[];
};

export const FACTORY_LABELS: readonly LabelSpec[] = [
  {
    name: "agent:implement",
    color: "fb8c00",
    description: "Request: the factory implements this issue",
  },
  {
    name: "agent:explore",
    color: "8250df",
    description: "Request: the factory explores this issue",
  },
  {
    name: "agent:review",
    color: "1d76db",
    description: "Request: the factory reviews this pull request",
  },
  {
    name: "agent:update-branch",
    color: "0e8a16",
    description:
      "Request: the factory brings this pull request up to date with its base",
  },
  {
    name: "agent:in-progress",
    color: "fbca04",
    description: "The factory is working on this",
  },
  {
    name: "agent:needs-attention",
    color: "d93f0b",
    description: "A factory run ended and needs the owner's attention",
  },
  {
    name: "needs-triage",
    color: "f9d0c4",
    description: "Maintainer needs to evaluate this ticket",
  },
  {
    name: "needs-info",
    color: "d876e3",
    description: "Waiting on the reporter for more information",
  },
  {
    name: "ready-for-agent",
    color: "0e8a16",
    description: "Fully specified and ready for an agent run",
  },
  {
    name: "needs-decision",
    color: "5319e7",
    description:
      "The owner decides, closes as completed, or rewrites the issue",
  },
  {
    name: "parked",
    color: "bfd4f2",
    description:
      "Not now: stays open, and no one works on it until the owner asks",
  },
  {
    name: "architecture",
    color: "006b75",
    description: "Architecture review or proposal",
  },
];

const normalColor = (color: string) => color.replace(/^#/u, "").toLowerCase();

/**
 * The changes the table needs against the repository's labels; none for a label that matches. GitHub answers a label
 * without a description with `null`, which counts as an empty description.
 */
export async function labelChanges(repository: string, gh: Gh) {
  const pages = await api<
    { name: string; color?: string; description?: string | null }[][]
  >(gh, `repos/${repository}/labels`, "--paginate", "--slurp");
  const byName = new Map(pages.flat().map((label) => [label.name, label]));
  const changes: LabelChange[] = [];
  for (const spec of FACTORY_LABELS) {
    const found = byName.get(spec.name);
    if (!found) {
      changes.push({ ...spec, action: "create", drift: [] });
      continue;
    }
    const drift: LabelChange["drift"] = [];
    if (normalColor(found.color ?? "") !== spec.color) drift.push("colour");
    if ((found.description ?? "") !== spec.description)
      drift.push("description");
    if (drift.length) changes.push({ ...spec, action: "update", drift });
  }
  return changes;
}

/** The report's words for a set of changes: `missing a, b; drifted c (colour), d (colour, description)`. */
export function describeChanges(changes: LabelChange[]) {
  const missing = changes.filter(({ action }) => action === "create");
  const drifted = changes.filter(({ action }) => action === "update");
  return [
    missing.length && `missing ${missing.map(({ name }) => name).join(", ")}`,
    drifted.length &&
      `drifted ${drifted.map(({ name, drift }) => `${name} (${drift.join(", ")})`).join(", ")}`,
  ]
    .filter(Boolean)
    .join("; ");
}
