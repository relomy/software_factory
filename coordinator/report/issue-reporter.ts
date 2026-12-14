// The fail-closed issue writer: one marked report comment per run, reconciled by its marker, written through an
// injected tracker client already bound to its repository and credential. Private to `coordinator/report.ts`.
import type { ActiveWriterSession } from "../writer-session.ts";
import { findByMarker } from "../markers.ts";

/** An issue comment, as far as the reporter reads it. */
interface ReportComment {
  id: number;
  body?: string | null;
}

/** What creating or updating a comment returns; only its id is read. */
type WrittenComment = { id?: number | null } | null | undefined;

/**
 * The tracker transport. The reporter never shells out to `gh` and never reads ambient credentials. The issue is the
 * report target's, passed to the client unread.
 */
interface IssueReporterClient {
  listComments(issue: unknown): Promise<ReportComment[]>;
  createComment(issue: unknown, body: string): Promise<WrittenComment>;
  updateComment?(
    issue: unknown,
    id: number,
    body: string,
  ): Promise<WrittenComment>;
}

interface IssueReporterOptions {
  session: ActiveWriterSession;
  client?: IssueReporterClient;
}

interface ReportPublication {
  issue: unknown;
  taskId: string;
  runId?: string;
  body: string;
}

export const REPORT_MARKER_PREFIX = "software-factory-run-report:";

export function reportMarker(taskId: string, runId?: string) {
  return `<!-- ${REPORT_MARKER_PREFIX}${taskId}${runId ? `:${runId}` : ""} -->`;
}

// The writer session says who writes; a `none` session writes nothing, so it is refused.
export function createIssueReporter({ session, client }: IssueReporterOptions) {
  if ((session.mode as string) === "none")
    throw new Error("GitHub writes require a writer session that can write");
  if (
    !client ||
    typeof client.listComments !== "function" ||
    typeof client.createComment !== "function"
  ) {
    throw new Error(
      "Issue reporting requires an injected tracker client with listComments and createComment",
    );
  }
  return {
    async publish({ issue, taskId, runId, body }: ReportPublication) {
      const existing = findByMarker(
        await client.listComments(issue),
        reportMarker(taskId, runId),
      );
      if (existing) {
        if (existing.body === body)
          return { status: "already-current", commentId: existing.id };
        if (typeof client.updateComment !== "function")
          throw new Error(
            "Issue reporting requires tracker comment updates to reconcile an existing report",
          );
        const updated = await client.updateComment(issue, existing.id, body);
        return { status: "updated", commentId: updated?.id ?? existing.id };
      }
      const created = await client.createComment(issue, body);
      return { status: "published", commentId: created?.id ?? null };
    },
  };
}
