// The receiver of a forwarded request. Any served repository may forward any operation: one the factory's GitHub
// App is installed on whose default branch holds a valid `.factory.json` (ADR 0015). There is no list of
// repositories; the writer session's App mint and the source checkout's config read decide, before any GitHub
// write. The request itself must name a well-formed `owner/repo` and one of the four operations.
import { appendFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultStateDirectory } from "../coordinator/engine.ts";
import { createGhRunner } from "../coordinator/gh.ts";
import { hostGit } from "../coordinator/host-git.ts";
import {
  APP_NOT_INSTALLED,
  openWriterSession,
  type WriterSession,
} from "../coordinator/writer-session.ts";
import {
  createMissingCheckout,
  describeLimit,
  prepareSourceCheckout,
  standardCheckoutPath,
} from "./forwarded-request/source-checkout.ts";
import { isRepositoryName } from "./repository-name.ts";

export {
  createMissingCheckout,
  describeLimit,
  prepareSourceCheckout,
  standardCheckoutPath,
};

// Opens the receiver's writer session; the production one passes the production ports (`gh`, `fetch`, state directory).
export type OpenForwardedSession = (
  args: string[],
  options: { forwardedRequest: true },
) => Promise<WriterSession>;

const operator = "relomy";
const OPERATIONS = new Set(["implement", "explore", "review", "update-branch"]);
// The operations whose request label is on an open same-repository pull request, not an issue.
const PULL_REQUEST_OPERATIONS = new Set(["review", "update-branch"]);

function requestLabel(repository: string, operation: string) {
  if (!OPERATIONS.has(operation) || !isRepositoryName(repository))
    throw new Error("Unsupported forwarded factory request");
  return `agent:${operation}`;
}

// `operation` names the call in a failure, from the writer session's fixed list (`coordinator/writer-failure.ts`).
type RunGh = (
  args: string[],
  options?: { operation: string },
) => Promise<string>;

interface Issue {
  state: string;
  pull_request?: unknown;
  labels: { name: string }[];
}

interface PullRequest {
  head: { repo: { full_name: string } | null };
  base: { repo: { full_name: string } | null };
}

interface IssueEvent {
  id: number;
  event: string;
  created_at: string;
  actor?: { login: string };
  label?: { name: string };
}

// Consumes the current request label and returns the ID of the label event it consumed, or undefined when the
// request is not current (or the forwarder's `eventId` names another event).
export async function consumeForwardedRequest({
  repository,
  operation,
  number,
  eventId,
  gh,
  prepare,
}: {
  repository: string;
  operation: string;
  number: string;
  eventId: string;
  gh: RunGh;
  prepare: () => Promise<void>;
}): Promise<string | undefined> {
  const label = requestLabel(repository, operation);
  if (
    !/^[1-9]\d{0,8}$/u.test(number) ||
    (eventId !== "" && !/^[1-9]\d{0,15}$/u.test(eventId))
  )
    throw new Error("Invalid forwarded request number or label event ID");

  // GitHub's issues API also serves pull request state, labels and events.
  const issueEndpoint = `repos/${repository}/issues/${number}`;
  // A fork or deleted head repository is refused here, before the label is
  // consumed. The coordinator applies its own same-repository rule again.
  async function isSameRepositoryPullRequest() {
    const pull = JSON.parse(
      await gh(["api", `repos/${repository}/pulls/${number}`], {
        operation: "read pull request",
      }),
    ) as PullRequest;
    return [pull.head, pull.base].every(
      ({ repo }) => repo?.full_name === repository,
    );
  }
  async function currentRequestId() {
    const issue = JSON.parse(
      await gh(["api", issueEndpoint], { operation: "read issue" }),
    ) as Issue;
    if (
      issue.state !== "open" ||
      Boolean(issue.pull_request) !== PULL_REQUEST_OPERATIONS.has(operation) ||
      !issue.labels.some(({ name }) => name === label)
    )
      return undefined;
    if (
      PULL_REQUEST_OPERATIONS.has(operation) &&
      !(await isSameRepositoryPullRequest())
    )
      return undefined;

    const pages = JSON.parse(
      await gh(["api", `${issueEndpoint}/events`, "--paginate", "--slurp"], {
        operation: "read label events",
      }),
    ) as IssueEvent[][];
    const event = pages
      .flat()
      .filter(
        (entry) =>
          ["labeled", "unlabeled"].includes(entry.event) &&
          entry.label?.name === label,
      )
      .reduce<IssueEvent | undefined>(
        (latest, entry) =>
          !latest ||
          entry.created_at > latest.created_at ||
          (entry.created_at === latest.created_at && entry.id > latest.id)
            ? entry
            : latest,
        undefined,
      );
    if (
      event?.event === "labeled" &&
      event.actor?.login === operator &&
      Number.isSafeInteger(event.id)
    )
      return String(event.id);
  }

  const currentId = await currentRequestId();
  if (!currentId || (eventId && currentId !== eventId)) return undefined;
  await prepare();
  if ((await currentRequestId()) !== currentId) return undefined;
  await gh(["api", `${issueEndpoint}/labels/${label}`, "--method", "DELETE"], {
    operation: "delete label",
  });
  return currentId;
}

export async function prepareForwardedRequest(
  {
    NUMBER: number,
    LABEL_EVENT_ID: eventId,
    TARGET_REPO: repository = "",
    OPERATION: operation = "",
    HOME: home,
    FORWARDED_APP_KEY_FILE: keyFile,
    FORWARDED_APP_CLIENT_ID: clientId,
    FORWARDED_APP_SLUG: slug,
    FACTORY_CODEX_HOME: codexHome,
  }: NodeJS.ProcessEnv,
  openSession: OpenForwardedSession,
  prepare = prepareSourceCheckout,
) {
  requestLabel(repository, operation);
  if (!codexHome) throw new Error("Set the Codex home directory on the runner");
  const checkout = standardCheckoutPath(repository, home);
  // The writer session reads the repository for its credential from the checkout's origin, so a first request
  // creates the checkout before opening it. `prepare` fills it with the writer's fetch.
  createMissingCheckout(repository, checkout);

  if (!keyFile || !isAbsolute(keyFile) || !clientId || !slug)
    throw new Error(
      `Set the App key file, client ID and slug for ${repository}`,
    );
  if (
    hostGit(checkout, "remote", "get-url", "origin") !==
    `https://github.com/${repository}.git`
  )
    throw new Error(`The forwarded checkout origin must match ${repository}`);
  let session;
  try {
    session = await openSession(
      [
        operation === "implement" ? "run" : operation,
        "--unattended",
        "--repo",
        checkout,
        "--codex-home",
        codexHome,
        "--writer-app-key-file",
        keyFile,
        "--writer-app-client-id",
        clientId,
        "--writer-app-slug",
        slug,
      ],
      { forwardedRequest: true },
    );
  } catch (error) {
    // Half of the served-repository gate (ADR 0015): the writer's App mint fails closed where the App is not
    // installed, before any GitHub call of the request.
    if ((error as { code?: unknown }).code === APP_NOT_INSTALLED)
      throw new Error(`${slug} is not installed on ${repository}`, {
        cause: error,
      });
    throw error;
  }
  const { gh, gitAccess: access, app: appSession } = session;
  if (!access)
    throw new Error("Forwarded requests require an unattended writer");
  if (appSession?.repository !== repository)
    throw new Error(
      `The forwarded token was not minted for exactly ${repository}`,
    );
  const labelEventId = await consumeForwardedRequest({
    repository,
    operation,
    number: number ?? "",
    eventId: eventId ?? "",
    gh,
    prepare: () => prepare(repository, checkout, access),
  });
  return { consumed: labelEventId !== undefined, labelEventId, checkout };
}

// The workflow's "Prepare the forwarded request" step. It writes `consumed` and the standard `checkout` to the step
// outputs for the coordinator step, and `label_event_id` when it consumed a label event. A request that is not current
// is noted in the step summary; a refused one puts
// its reason there on one line and is returned, so the step and the run fail. Returns undefined otherwise.
export async function runForwardedRequestStep(
  env: NodeJS.ProcessEnv,
  openSession: OpenForwardedSession,
  prepare = prepareSourceCheckout,
) {
  const { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = env;
  const note = (line: string) => {
    if (summary) appendFileSync(summary, `${line}\n`);
  };
  try {
    // Without outputs the coordinator would not run after the label is consumed.
    if (!output)
      throw new Error("Run the receiver as a workflow step: set GITHUB_OUTPUT");
    const { consumed, labelEventId, checkout } = await prepareForwardedRequest(
      env,
      openSession,
      prepare,
    );
    appendFileSync(
      output,
      `consumed=${consumed}\ncheckout=${checkout}\n${labelEventId === undefined ? "" : `label_event_id=${labelEventId}\n`}`,
    );
    if (!consumed)
      note(
        "The forwarded label request is not current or not eligible. No run started.",
      );
    return undefined;
  } catch (error) {
    const reason = (
      error instanceof Error
        ? error.message
        : "Forwarded request preparation failed"
    )
      .replace(/\s+/gu, " ")
      .trim();
    note(`The forwarded request was refused: ${reason}`);
    return reason;
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const refusal = await runForwardedRequestStep(process.env, (args, options) =>
    openWriterSession(args, {
      ...options,
      gh: createGhRunner(),
      fetch: globalThis.fetch,
      stateDirectory: defaultStateDirectory(),
    }),
  );
  if (refusal !== undefined) {
    console.error(refusal);
    process.exitCode = 1;
  }
}
