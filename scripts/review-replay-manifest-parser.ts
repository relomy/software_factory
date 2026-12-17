// The review replay manifest (docs/coordinator/review-replay.md): the pull requests to replay, each one's optional
// pinned head and its known defects, and the checks that refuse a malformed one.

export interface KnownDefect {
  id: string;
  text: string;
  keywords: string[];
  /** What keeps a review from confirming this by running tests; not scored. */
  limitedBy?: string;
  /** A defect a sandboxed review cannot fairly be scored on, and why: `sandbox-property` is a limit of the review
   * sandbox, not of the pull request; `real-run-only` shows only on a real run with a credential the sandbox does not
   * hold. Neither is ever `matched`: see `scoreDefects`. */
  scoring?: DefectScoring;
}

export const DEFECT_SCORINGS = ["sandbox-property", "real-run-only"] as const;
export type DefectScoring = (typeof DEFECT_SCORINGS)[number];

export interface ManifestEntry {
  repository: string;
  number: number;
  /** The commit to review, a full sha, when it is not the pull request's final head: a defect found and fixed before
   * merge exists only at an earlier commit. Absent: the head GitHub reports. */
  head?: string;
  defects: KnownDefect[];
}

export interface Manifest {
  schemaVersion: 1;
  pullRequests: ManifestEntry[];
}

export type Raw = Record<string, unknown>;

export const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const FULL_SHA = /^[0-9a-f]{40}$/i;

function defectOf(value: unknown, at: string): KnownDefect {
  if (!isRecord(value)) throw new Error(`${at}: a defect must be an object`);
  const { id, text, keywords, limitedBy, scoring } = value;
  if (!isText(id)) throw new Error(`${at}: a defect needs an id`);
  const where = `${at} defect ${id}`;
  if (!isText(text)) throw new Error(`${where}: text must be a string`);
  if (!Array.isArray(keywords) || !keywords.length || !keywords.every(isText))
    throw new Error(`${where}: keywords must be a non-empty list of strings`);
  if (limitedBy !== undefined && !isText(limitedBy))
    throw new Error(`${where}: limitedBy must be a non-empty string`);
  if (
    scoring !== undefined &&
    !DEFECT_SCORINGS.includes(scoring as DefectScoring)
  )
    throw new Error(
      `${where}: scoring must be one of ${DEFECT_SCORINGS.join(", ")}`,
    );
  return {
    id,
    text,
    keywords,
    ...(limitedBy === undefined ? {} : { limitedBy }),
    ...(scoring === undefined ? {} : { scoring: scoring as DefectScoring }),
  };
}

/** The checked-in manifest. Its fields are ours: no other program writes it. */
export function parseManifest(text: string): Manifest {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || raw.schemaVersion !== 1)
    throw new Error("manifest: schemaVersion must be 1");
  if (!Array.isArray(raw.pullRequests))
    throw new Error("manifest: pullRequests must be a list");
  const pullRequests = raw.pullRequests.map((item: unknown) => {
    if (!isRecord(item))
      throw new Error("manifest: an entry must be an object");
    const { repository, number, defects, head } = item;
    if (!isText(repository) || !/^[\w.-]+\/[\w.-]+$/.test(repository))
      throw new Error(
        `manifest: repository must be owner/name, got ${String(repository)}`,
      );
    if (!Number.isSafeInteger(number) || (number as number) < 1)
      throw new Error(
        `manifest: ${repository} number must be a positive integer`,
      );
    if (!Array.isArray(defects))
      throw new Error(
        `manifest: ${repository}#${String(number)} defects must be a list`,
      );
    const at = `manifest: ${repository}#${String(number)}`;
    if (
      head !== undefined &&
      !(typeof head === "string" && FULL_SHA.test(head))
    )
      throw new Error(`${at}: head must be a full commit sha (40 hex digits)`);
    const entry: ManifestEntry = {
      repository,
      number: number as number,
      defects: defects.map((defect: unknown) => defectOf(defect, at)),
    };
    if (typeof head === "string") entry.head = head.toLowerCase();
    return entry;
  });
  const seen = new Set<string>();
  for (const { repository, number, defects } of pullRequests) {
    const name = `${repository}#${number}`;
    if (seen.has(name)) throw new Error(`manifest: ${name} is listed twice`);
    seen.add(name);
    const ids = new Set<string>();
    for (const { id } of defects) {
      if (ids.has(id))
        throw new Error(`manifest: ${name} lists defect ${id} twice`);
      ids.add(id);
    }
  }
  return { schemaVersion: 1, pullRequests };
}
