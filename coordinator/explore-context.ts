import {
  normaliseReferenceUrl,
  parseIssueUrl,
  parseReferenceState,
  type ReferenceState,
} from "./explore-reference.ts";
import { stopCodeOf } from "./stop-code.ts";
import {
  REFUSED_REFERENCE_STATUSES,
  type WriterFailureInput,
} from "./writer-failure.ts";
import { UntrustedAuthorError } from "./trusted-text.ts";

// Linked context has a separate envelope: it never displaces mandatory origin data.
const MAX_REFERENCES = 5;
const MAX_BYTES = 24 * 1024;
const MAX_REFERENCE_BYTES = 8 * 1024;
const MAX_CANDIDATES = 20;

interface ExploreReference {
  url: string;
  status: string;
  reason: string;
  content?: unknown;
  state?: ReferenceState;
}

// What a run's own problem looks like to a stub read: a deadline, a 401 or 429, or the unattended session's refusal
// of further GitHub access. An abort is checked against the signal, not the error. Everything else (a 404, a 5xx, a
// network error, an unreadable response) is a failed read: the reference just gets no stub.
// A refused read (`REFUSED_REFERENCE_STATUSES`: 403, 404, 410) is the settled non-fatal case, as for the content read.
const RUN_STOPPING_STATUSES = [401, 429];
function stopsTheRun(error: unknown) {
  if (stopCodeOf(error) === "timeout") return true;
  const failure = error as WriterFailureInput;
  if (REFUSED_REFERENCE_STATUSES.includes(failure?.status as number))
    return false;
  return (
    RUN_STOPPING_STATUSES.includes(failure?.status as number) ||
    (typeof failure?.message === "string" &&
      failure.message.startsWith("Unattended GitHub access failed"))
  );
}

export interface ExploreContext {
  scope: string;
  references: ExploreReference[];
  additionalOmissions: number;
}

export interface ReferenceLoadOptions {
  repo: string;
  head: string;
  issue: { number?: unknown; body?: string | null };
  comments: { body: string }[];
  github: {
    getReference: (url: string) => Promise<unknown>;
    getReferenceState?: (url: string) => Promise<unknown>;
  };
  /** The investigation's signal: once aborted, nothing the loader reads is a failed read. */
  signal?: AbortSignal;
  bounded: (read: () => unknown) => unknown;
  context: Pick<ExploreContext, "references" | "additionalOmissions">;
}

export async function loadExploreReferences({
  repo,
  head,
  issue,
  comments,
  github,
  signal,
  bounded,
  context,
}: ReferenceLoadOptions) {
  const seen = new Set([`https://github.com/${repo}/issues/${issue.number}`]);
  const candidates: string[] = [];
  for (const text of [
    issue.body ?? "",
    ...comments.map((comment) => comment.body),
  ]) {
    for (const match of text.matchAll(
      /https?:\/\/[^\s<>"\x60]+|(?<![\w/])(?:[\w.-]+\/[\w.-]+)?#\d+\b|\]\(([^\s)]+)\)/gu,
    )) {
      const raw = (match[1] ?? match[0]).replace(/[).,;]+$/u, "");
      let url = raw;
      if (match[1] && !raw.startsWith("http") && !raw.startsWith("#")) {
        const path = raw.replace(/^\.\//u, "");
        if (
          !path.split("/").some((part) => part === ".." || !part) &&
          !path.includes(":")
        )
          url = `https://github.com/${repo}/blob/${head}/${path}`;
      } else if (!raw.startsWith("http")) {
        const [target, number] = raw.split("#");
        url = `https://github.com/${target || repo}/issues/${number}`;
      }
      url = url.replace(/#.*$/u, "");
      url = normaliseReferenceUrl(url, repo);
      if (seen.has(url)) continue;
      seen.add(url);
      if (candidates.length < MAX_CANDIDATES) candidates.push(url);
      else context.additionalOmissions++;
    }
  }
  let attempts = 0;
  let bytes = 0;
  for (const url of candidates) {
    const reference: ExploreReference = {
      url,
      status: "omitted",
      reason:
        "Unsupported reference; only GitHub issues and blob documents are loaded",
    };
    context.references.push(reference);
    if (url.length > 2048) {
      reference.url = "(Reference URL exceeds 2048 characters)";
      reference.reason = "Reference URL length bound";
      continue;
    }
    if (
      !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues\/\d+|blob\/[^?#]+)$/u.test(
        url,
      )
    )
      continue;
    // The writer credential is scoped to the run's own repository. A read elsewhere fails, and an
    // unattended failure stops all further GitHub access, so such references are never fetched.
    const [, owner, name] = url.match(
      /^https:\/\/github\.com\/([^/]+)\/([^/]+)\//u,
    )!;
    if (`${owner}/${name}`.toLowerCase() !== repo.toLowerCase()) {
      reference.status = "out-of-scope";
      reference.reason =
        "Repository is outside the run's own repository and the token's scope; not fetched";
      continue;
    }
    // The state is closed values only, so it is read for every same-repository issue or PR, whatever the
    // content budget or the author's trust; a failed read leaves no state.
    if (github.getReferenceState && parseIssueUrl(url)) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Stub reads are bounded by MAX_CANDIDATES and run in order.
        const read = await bounded(() => github.getReferenceState!(url));
        const state = parseReferenceState(read);
        if (state) reference.state = state;
      } catch (error) {
        // A problem of the run itself is not a failed read: it stops the run.
        if (signal?.aborted || stopsTheRun(error)) throw error;
      }
    }
    if (attempts >= MAX_REFERENCES || bytes >= MAX_BYTES) {
      reference.reason = "Linked-reference count or byte budget exhausted";
      continue;
    }
    attempts++;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Respect the shared reference-fetch budget before starting another request.
      const content = await bounded(() => github.getReference(url));
      if (!content || typeof content !== "object")
        throw new Error("Unreadable reference");
      const size = Buffer.byteLength(JSON.stringify(content), "utf8");
      if (size > MAX_REFERENCE_BYTES || bytes + size > MAX_BYTES) {
        reference.reason =
          "Linked-reference byte budget; content omitted without truncation";
        continue;
      }
      bytes += size;
      Object.assign(reference, {
        status: "read",
        reason: "Loaded in full for investigation",
        content,
      });
    } catch (error) {
      if (error instanceof UntrustedAuthorError) {
        // The reference's URL comes from issue text, so only its `owner/repo#n` is echoed.
        const ref = parseIssueUrl(url);
        console.error(
          `Dropped linked reference ${ref ? `${ref.target}#${ref.number}` : "(issue)"}: ${error.message}`,
        );
        reference.status = "omitted";
        reference.reason =
          "Written by an untrusted author; not read (only an owner, a collaborator or the factory's App is trusted)";
      } else {
        reference.status = "inaccessible";
        reference.reason = "Reference could not be loaded completely";
      }
    }
  }
}

export function exploreContextReport(context: ExploreContext) {
  return (
    `\n\n### References read and context limitations\n\n${context.scope}\n\n` +
    (context.references
      .map(
        (reference) =>
          `- ${reference.url}: ${reference.status} — ${reference.reason}`,
      )
      .join("\n") ||
      "No linked references were found in the originating discussion.") +
    (context.additionalOmissions
      ? `\n${context.additionalOmissions} additional distinct references omitted by the candidate bound.`
      : "")
  );
}
