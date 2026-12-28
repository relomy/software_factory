// Checks that every `#N` issue reference in a pull request body uses a closing
// keyword (Fixes/Closes/Resolves) or an explicit non-closing marker
// (Refs/Part of/Blocked by) (see issue #235). Each marker takes one reference,
// except the documented `Blocked by: #1, #2` line, which takes a
// comma-separated list.
//
// The rule itself is `coordinator/issue-references.ts`, shared with the coordinator's publication, which repairs a
// body before publishing it. Known limitation: only `#N` references are checked.
//
// Two modes: with PR_NUMBER it checks the pull request's current body from the
// API (the issue-reference step of `pr-text.yml`); with `--body-file <path|->` it
// checks a draft body before `gh pr create`.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  checkIssueReferences,
  parseIssueReferences,
  unmarkedReferenceMessage,
} from "../coordinator/issue-references.ts";

export { checkIssueReferences, parseIssueReferences, unmarkedReferenceMessage };

const USAGE =
  "Usage: pr-issue-references.ts [--body-file <path|->]  (no flag: read PR_NUMBER's body from the API)";

// `--body-file <path>` checks a draft body before the pull request exists;
// `-` reads stdin. Returns undefined without the flag.
function bodyFileArgument(argv: string[]) {
  if (!argv.length) return undefined;
  const [flag, path, ...rest] = argv;
  if (flag !== "--body-file" || !path || rest.length) throw new Error(USAGE);
  return path;
}

const readBodyFile = (path: string) =>
  readFileSync(path === "-" ? 0 : path, "utf8");

const REQUEST_TIMEOUT_MS = 15_000;

// The GitHub REST client for `env`: `get("issues/5")` requests that path of
// `GITHUB_REPOSITORY`. The hook (`pr-reference-hook.ts`) builds its own.
export function createApi(
  env: NodeJS.ProcessEnv,
  fetchJson: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
  return (path: string) => {
    if (!env.GITHUB_REPOSITORY)
      throw new Error(
        "GITHUB_REPOSITORY (owner/name) is needed to look up an unmarked #N.",
      );
    return fetchJson(`${apiUrl}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        // A draft check may run without a token; a private repository then
        // answers 404 and the lookup error below says so.
        ...(env.GITHUB_TOKEN
          ? { authorization: `Bearer ${env.GITHUB_TOKEN}` }
          : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((failure: Error) => {
      throw new Error(`GitHub request for ${path} failed: ${failure.message}`);
    });
  };
}

// A primary limit answers 403 or 429 with no quota left; a secondary one may
// send `retry-after` instead.
const isRateLimited = ({ status, headers }: Response) =>
  status === 429 ||
  (status === 403 &&
    (headers.get("x-ratelimit-remaining") === "0" ||
      headers.has("retry-after")));

const answered = (response: Response) =>
  `GitHub returned ${response.status}${isRateLimited(response) ? " (rate limit: wait, then re-run)" : ""}`;

// Whether `#number` is a pull request. Throws when the API cannot say. Without
// a token, a private repository answers 404 (or 401/403) for its own issues, so
// that failure names the unset GITHUB_TOKEN and the fix; the token is never
// printed.
export function createIsPullRequest(
  get: ReturnType<typeof createApi>,
  { tokenSet }: { tokenSet: boolean },
) {
  return async (number: number) => {
    const response = await get(`issues/${number}`);
    if (!response.ok) {
      const hint =
        response.status === 404
          ? ` If #${number} is not an issue reference, such as a hex colour, wrap it in backticks.`
          : "";
      if (
        !tokenSet &&
        !isRateLimited(response) &&
        [401, 403, 404].includes(response.status)
      )
        throw new Error(
          `Could not resolve #${number}: GitHub returned ${response.status}, and GITHUB_TOKEN is unset. A private repository hides issues from unauthenticated requests, so #${number} may exist. Re-run with a token: GITHUB_TOKEN="$(gh auth token)" node scripts/pr-issue-references.ts --body-file <path>.${hint}`,
        );
      throw new Error(
        `Could not resolve #${number}: ${answered(response)}.${hint}`,
      );
    }
    return Boolean(
      ((await response.json()) as { pull_request?: unknown }).pull_request,
    );
  };
}

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  fetchJson = fetch,
  readFile = readBodyFile,
  error = console.error,
  timeoutMs,
}: {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  fetchJson?: typeof fetch;
  readFile?: (path: string) => string;
  error?: (message: string) => void;
  timeoutMs?: number;
} = {}) {
  const get = createApi(env, fetchJson, timeoutMs);
  try {
    const bodyFile = bodyFileArgument(argv);
    let body;
    if (bodyFile === undefined) {
      if (!/^\d+$/.test(env.PR_NUMBER ?? ""))
        throw new Error("PR_NUMBER must be the pull request number.");
      // The current body, not the event payload, so a re-run sees later edits.
      const pullResponse = await get(`pulls/${env.PR_NUMBER}`);
      if (!pullResponse.ok)
        throw new Error(
          `Could not read pull request #${env.PR_NUMBER}: ${answered(pullResponse)}.`,
        );
      body =
        ((await pullResponse.json()) as { body?: string | null }).body ?? "";
    } else {
      body = readFile(bodyFile);
    }
    const invalid = await checkIssueReferences(
      body,
      createIsPullRequest(get, { tokenSet: Boolean(env.GITHUB_TOKEN) }),
    );
    for (const number of invalid) error(unmarkedReferenceMessage(number));
    return invalid.length ? 1 : 0;
  } catch (failure) {
    error((failure as Error).message);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await main();
}
