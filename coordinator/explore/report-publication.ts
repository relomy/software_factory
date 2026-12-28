// The saved-report retry of `explore publish --run-id`: marker reconciliation, durable publication intent, the retained
// writer identity and the 30 s window. Private to `coordinator/explore.ts`.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultStateDirectory } from "../engine.ts";
import { retainExecutionLease } from "../execution-cleanup.ts";
import { acquireLease, releaseLease, WAIT_FOR_PRUNE } from "../lease.ts";
import { resolveModelSelection } from "../model-selection.ts";
import { saveRecordAtomicallySync } from "../save-record.ts";
import {
  parseSavedWriterIdentity,
  type ActiveWriterIdentity,
  type SavedWriterIdentity,
} from "../writer-session.ts";
import { fileCandidates, type CandidateRun } from "./candidate-filing.ts";
import { validateExploreTarget } from "./github.ts";
import type { ExploreGithub } from "./progress.ts";

interface PublicationOptions {
  runId?: string;
  stateDir?: string;
  issue: number;
}

interface PublicationComment {
  id?: unknown;
}

interface SavedExplorePublication {
  status: string;
  attempts?: number;
  error?: string;
  comment?: PublicationComment;
}

interface SavedExploreRun extends CandidateRun {
  cleanupError?: string;
  executionConfig?: { runner?: string };
  kind?: string;
  runId?: string;
  taskId?: string;
  repo?: string;
  issue: number;
  report: string;
  terminationReason?: string;
  writerIdentity?: unknown;
  publication: SavedExplorePublication;
}

interface ListedComment extends PublicationComment {
  body?: string;
}

interface PublicationGithub {
  identity?: ActiveWriterIdentity | null;
  listComments: (issue: number) => Promise<ListedComment[]>;
  getIssue: (
    issue: number,
  ) => Promise<Parameters<typeof validateExploreTarget>[0]>;
  createComment: (
    issue: number,
    body: string,
  ) => Promise<PublicationComment | undefined>;
  createIssue: ExploreGithub["createIssue"];
  listIssuesCreatedBy: ExploreGithub["listIssuesCreatedBy"];
  closeIssue: ExploreGithub["closeIssue"];
}

type CreatePublicationGithub = (options: {
  repo: string;
  signal: AbortSignal;
}) => Promise<PublicationGithub>;

// The identity a saved report may be republished under. `none` wrote nothing and an unrecognised saved identity names
// no writer, so neither has one.
function republishableIdentity(
  saved: SavedWriterIdentity,
): ActiveWriterIdentity | undefined {
  if (saved === "unrecognised") return undefined;
  switch (saved.mode) {
    case "none":
      return undefined;
    case "github-app":
    case "explicit-credential":
    case "gh-fallback":
      return saved;
    default: {
      const unhandled: never = saved;
      throw new Error(
        `Unhandled writer identity: ${JSON.stringify(unhandled)}`,
      );
    }
  }
}

export async function publishExploreRun(
  options: PublicationOptions,
  repo: string,
  createGithub: CreatePublicationGithub,
) {
  if (!/^explore-[a-f0-9-]+$/u.test(options.runId ?? ""))
    throw new Error("explore publish requires --run-id <saved Explore run>");
  const directory = options.stateDir
    ? resolve(options.stateDir)
    : defaultStateDirectory();
  // No signal handlers are installed here, so a signal ends the wait by ending the process.
  const lease = await acquireLease(directory, options.runId!, repo, {
    ...WAIT_FOR_PRUNE,
    signal: undefined,
  });
  const statePath = join(directory, `${options.runId}.json`);
  let state: SavedExploreRun;
  const save = () =>
    saveRecordAtomicallySync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Explore publication timed out")),
    30_000,
  );
  let abort: (() => void) | undefined;
  try {
    state = JSON.parse(readFileSync(statePath, "utf8")) as SavedExploreRun;
    if (state.cleanupError)
      throw new Error(
        "Previous execution termination is unconfirmed; verify all children stopped before publication recovery",
      );
    resolveModelSelection(
      { ...options, runner: state.executionConfig?.runner ?? "sandcastle" },
      {
        saved: state.executionConfig,
        recovery: true,
      } as Parameters<typeof resolveModelSelection>[1],
    );
    if (
      state.kind !== "explore" ||
      state.runId !== options.runId ||
      state.taskId !== options.runId ||
      state.repo !== repo ||
      state.issue !== options.issue
    )
      throw new Error(
        "Saved Explore run does not match the requested repository, issue and run identity",
      );
    const savedIdentity = republishableIdentity(
      parseSavedWriterIdentity(state.writerIdentity),
    );
    if (
      typeof state.report !== "string" ||
      !state.report.startsWith(
        `<!-- software-factory-explore:${state.runId} -->\n`,
      ) ||
      state.report.length > 60_000 ||
      !savedIdentity ||
      ![
        "not-published",
        "publishing",
        "failed",
        "conflict",
        "published",
      ].includes(state.publication?.status)
    )
      throw new Error(
        "Saved Explore run has no usable report, publication status or writer identity",
      );
    const expired = new Promise<never>((_, reject) => {
      abort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", abort, { once: true });
    });
    // The window may close while nothing is waiting on it.
    expired.catch(() => {});
    // Races one host step against the retry's window.
    const bounded = async <T>(operation: () => T | Promise<T>): Promise<T> => {
      controller.signal.throwIfAborted();
      return Promise.race([Promise.resolve().then(operation), expired]);
    };
    const retainIfAborted = () => {
      if (!controller.signal.aborted) return;
      retainExecutionLease(
        lease,
        new Error("Publication aborted; termination is unconfirmed"),
      );
      state.cleanupError = lease.cleanupError;
    };
    let github: PublicationGithub | undefined;
    try {
      await bounded(async () => {
        github = await createGithub({
          repo,
          signal: controller.signal,
        });
        const marker = `<!-- software-factory-explore:${state.runId} -->`;
        const comments = await github.listComments(state.issue);
        controller.signal.throwIfAborted();
        if (
          !Array.isArray(comments) ||
          comments.some((comment) => typeof comment.body !== "string")
        )
          throw new Error(
            "Complete publication discussion could not be loaded",
          );
        const matches = comments.filter((comment) =>
          comment.body?.includes(marker),
        );
        const previousId = state.publication.comment?.id;
        const existing = previousId
          ? comments.find(
              (comment) => String(comment.id) === String(previousId),
            )
          : matches[0];
        if (
          matches.length > 1 ||
          (previousId && !existing) ||
          (existing &&
            (existing.body !== state.report ||
              (matches[0] && String(matches[0].id) !== String(existing.id))))
        ) {
          const error: Error & { code?: string } = new Error(
            "Explore publication conflict: comment was edited, removed or its run marker changed/duplicated",
          );
          error.code = "EXPLORE_PUBLICATION_CONFLICT";
          throw error;
        }
        if (
          !existing &&
          (github.identity?.mode !== savedIdentity.mode ||
            github.identity?.login !== savedIdentity.login)
        )
          throw new Error(
            `Explore publication writer identity changed (saved ${savedIdentity.mode} ${savedIdentity.login}, current ${github.identity?.mode} ${github.identity?.login}); restore the saved writer identity before retrying`,
          );
        if (!existing) {
          validateExploreTarget(
            await github.getIssue(state.issue),
            state.issue,
          );
          controller.signal.throwIfAborted();
          state.publication = {
            ...state.publication,
            status: "publishing",
            attempts: (state.publication.attempts ?? 0) + 1,
          };
          save();
        }
        const comment =
          existing ?? (await github.createComment(state.issue, state.report));
        controller.signal.throwIfAborted();
        if (!comment?.id)
          throw new Error(
            "GitHub publication returned no comment identity; publication is unconfirmed",
          );
        const { error: _previousError, ...publication } = state.publication;
        state.publication = { ...publication, status: "published", comment };
      });
    } catch (error) {
      retainIfAborted();
      state.publication = {
        ...state.publication,
        status:
          (error as { code?: unknown } | undefined)?.code ===
          "EXPLORE_PUBLICATION_CONFLICT"
            ? "conflict"
            : "failed",
        error: String(error),
      };
    }
    save();
    // Candidates are filed and the review issue closed only after the report is confirmed, and a failure of either
    // leaves it published. A run that did not end normally does neither, unless its filing had already started, which
    // only a normal end does.
    if (
      state.publication.status === "published" &&
      (state.terminationReason === "normal" || state.candidateIssues)
    ) {
      try {
        await fileCandidates({
          run: state,
          writer: savedIdentity,
          github: github!,
          bounded,
          save,
        });
      } catch {
        // `fileCandidates` saved and printed the failure.
        retainIfAborted();
        save();
      }
    }
    const exitCode =
      state.terminationReason === "normal" &&
      state.publication.status === "published" &&
      !state.candidateFilingError &&
      !state.reviewCloseError
        ? 0
        : 1;
    console.log(JSON.stringify({ ...state, statePath, exitCode }, null, 2));
    return exitCode;
  } finally {
    clearTimeout(timer);
    if (abort) controller.signal.removeEventListener("abort", abort);
    await releaseLease(lease, options.runId!);
  }
}
