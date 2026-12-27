import { isRepositoryName } from "../repository-name.ts";

// The changed lines of pull requests, read from GitHub in batches for the run report's size bands.
//
// The response is GitHub's GraphQL `PullRequest.files` connection (`PullRequestChangedFile`: `path`, `additions`,
// `deletions`; `pageInfo`: `hasNextPage`, `endCursor`), https://docs.github.com/en/graphql/reference/pulls. The size is
// the pull request's as it is now, not as it was when a run ended.

/** Runs `gh` with the arguments and returns its standard output. */
export type RunGh = (args: string[]) => string;

export interface PullRequestRef {
  repository: string;
  number: number;
}

export const pullRequestUrl = ({ repository, number }: PullRequestRef) =>
  `https://github.com/${repository}/pull/${number}`;

/** The files a size leaves out, in the report's words: generated text that says little about the size of a change. */
export const SIZE_RULE =
  "lockfiles (*.lock, *.lockfile, *-lock.yaml, bun.lockb, go.sum), *.json, *.snap, __snapshots__/, fixture/ and fixtures/";

const NOT_COUNTED =
  /(?:^|\/)(?:fixtures?|__snapshots__)\/|(?:\.json|\.snap|\.lock|\.lockfile|\.lockb|-lock\.yaml|(?:^|\/)go\.sum)$/u;

const BATCH = 40;

interface Pending {
  pullRequest: PullRequestRef;
  lines: number;
  after?: string;
}

const queryOf = (batch: Pending[]) =>
  `query { ${batch
    .map(({ pullRequest, after }, index) => {
      const [owner, name] = pullRequest.repository.split("/");
      const page =
        after === undefined ? "" : `, after: ${JSON.stringify(after)}`;
      return `p${index}: repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${pullRequest.number}) { files(first: 100${page}) { pageInfo { hasNextPage endCursor } nodes { path additions deletions } } } }`;
    })
    .join(" ")} }`;

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? Object.entries(value).find(([key]) => key === name)?.[1]
    : undefined;

// The counted lines of one page of files, or null when the page is not one.
function linesOf(nodes: unknown): number | null {
  if (!Array.isArray(nodes)) return null;
  let lines = 0;
  for (const node of nodes) {
    const path = field(node, "path");
    const additions = field(node, "additions");
    const deletions = field(node, "deletions");
    if (
      typeof path !== "string" ||
      typeof additions !== "number" ||
      typeof deletions !== "number"
    )
      return null;
    if (!NOT_COUNTED.test(path)) lines += additions + deletions;
  }
  return lines;
}

// The `data` of a query. `gh` exits non-zero when any alias fails, with the others' data still on standard output.
function ask(
  batch: Pending[],
  gh: RunGh,
  warn: (message: string) => void,
): unknown {
  let out: unknown;
  try {
    out = gh(["api", "graphql", "-f", `query=${queryOf(batch)}`]);
  } catch (error) {
    // The error's message repeats the whole query; `gh` says why on standard error.
    const reason = field(error, "stderr");
    warn(
      typeof reason === "string" && reason.trim() !== ""
        ? reason.trim()
        : "gh failed and gave no reason",
    );
    out = field(error, "stdout");
  }
  try {
    return field(JSON.parse(String(out)), "data");
  } catch {
    return undefined;
  }
}

/** The changed lines of each pull request by its URL; one that cannot be read has no entry. */
export function fetchPullRequestSizes(
  pullRequests: PullRequestRef[],
  gh: RunGh,
  warn: (message: string) => void = () => {},
): Map<string, number> {
  const sizes = new Map<string, number>();
  // A repository name goes into the query text, so only a well-formed one does.
  const pending: Pending[] = pullRequests
    .filter(
      ({ repository, number }) =>
        isRepositoryName(repository) && Number.isSafeInteger(number),
    )
    .map((pullRequest) => ({ pullRequest, lines: 0 }));
  while (pending.length > 0) {
    const batch = pending.splice(0, BATCH);
    const data = ask(batch, gh, warn);
    for (const [index, entry] of batch.entries()) {
      const files = field(
        field(field(data, `p${index}`), "pullRequest"),
        "files",
      );
      const lines = linesOf(field(files, "nodes"));
      if (lines === null) continue;
      const total = entry.lines + lines;
      const info = field(files, "pageInfo");
      const cursor = field(info, "endCursor");
      if (field(info, "hasNextPage") !== true)
        sizes.set(pullRequestUrl(entry.pullRequest), total);
      else if (typeof cursor === "string")
        pending.push({ ...entry, lines: total, after: cursor });
    }
    for (const { pullRequest } of batch) {
      const url = pullRequestUrl(pullRequest);
      // One with a page still to read is pending, not unread.
      if (
        !sizes.has(url) &&
        !pending.some((e) => e.pullRequest === pullRequest)
      )
        warn(`Pull request size not recorded: ${url}`);
    }
  }
  return sizes;
}
