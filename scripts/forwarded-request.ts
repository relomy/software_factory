import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { openWriterSession } from "../coordinator/cli.ts";
import { hostGit } from "../coordinator/host-git.ts";
import {
  isForwardedRequest,
  standardCheckoutPath,
  usesAppWriter,
} from "./forwarded-repos.ts";
import {
  createMissingCheckout,
  fetchFailureMessage,
  prepareSourceCheckout,
} from "./forwarded-request/source-checkout.ts";

export { createMissingCheckout, fetchFailureMessage, prepareSourceCheckout };

const operator = "relomy";

function requestLabel(repository: string, operation: string) {
  if (!isForwardedRequest(repository, operation))
    throw new Error("Unsupported forwarded factory request");
  return `agent:${operation}`;
}

// `operation` names the call in a failure, from the writer session's fixed list (`coordinator/writer-failure.mjs`).
type RunGh = (
  args: string[],
  options?: { operation: string }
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
}) {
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
      })
    ) as PullRequest;
    return [pull.head, pull.base].every(
      ({ repo }) => repo?.full_name === repository
    );
  }
  async function currentRequestId() {
    const issue = JSON.parse(
      await gh(["api", issueEndpoint], { operation: "read issue" })
    ) as Issue;
    if (
      issue.state !== "open" ||
      Boolean(issue.pull_request) !== (operation === "review") ||
      !issue.labels.some(({ name }) => name === label)
    )
      return undefined;
    if (operation === "review" && !(await isSameRepositoryPullRequest()))
      return undefined;

    const pages = JSON.parse(
      await gh(["api", `${issueEndpoint}/events`, "--paginate", "--slurp"], {
        operation: "read label events",
      })
    ) as IssueEvent[][];
    const event = pages
      .flat()
      .filter(
        (entry) =>
          ["labeled", "unlabeled"].includes(entry.event) &&
          entry.label?.name === label
      )
      .reduce<IssueEvent | undefined>(
        (latest, entry) =>
          !latest ||
          entry.created_at > latest.created_at ||
          (entry.created_at === latest.created_at && entry.id > latest.id)
            ? entry
            : latest,
        undefined
      );
    if (
      event?.event === "labeled" &&
      event.actor?.login === operator &&
      Number.isSafeInteger(event.id)
    )
      return String(event.id);
  }

  const currentId = await currentRequestId();
  if (!currentId || (eventId && currentId !== eventId)) return false;
  await prepare();
  if ((await currentRequestId()) !== currentId) return false;
  await gh(["api", `${issueEndpoint}/labels/${label}`, "--method", "DELETE"], {
    operation: "delete label",
  });
  return true;
}

export async function prepareForwardedRequest(
  {
    NUMBER: number,
    LABEL_EVENT_ID: eventId,
    TARGET_REPO: repository = "",
    OPERATION: operation = "",
    HOME: home,
    FORWARDED_WRITER_TOKEN_FILE: tokenFile,
    FORWARDED_APP_KEY_FILE: keyFile,
    FORWARDED_APP_CLIENT_ID: clientId,
    FORWARDED_APP_SLUG: slug,
    FACTORY_CODEX_HOME: codexHome,
  }: NodeJS.ProcessEnv,
  openSession: typeof openWriterSession,
  prepare = prepareSourceCheckout
) {
  requestLabel(repository, operation);
  if (!codexHome) throw new Error("Set the Codex home directory on the runner");
  const checkout = standardCheckoutPath(repository, home);
  // The writer session reads the repository for its credential from the checkout's origin, so a first request
  // creates the checkout before opening it. `prepare` fills it with the writer's fetch.
  createMissingCheckout(repository, checkout);

  const usesApp = usesAppWriter(repository, operation);
  let writerArgs;
  if (usesApp) {
    if (!keyFile || !isAbsolute(keyFile) || !clientId || !slug)
      throw new Error(
        `Set the App key file, client ID and slug for ${repository}`
      );
    if (
      hostGit(checkout, "remote", "get-url", "origin") !==
      `https://github.com/${repository}.git`
    )
      throw new Error(`The forwarded checkout origin must match ${repository}`);
    writerArgs = [
      "--writer-app-key-file",
      keyFile,
      "--writer-app-client-id",
      clientId,
      "--writer-app-slug",
      slug,
    ];
  } else {
    if (!tokenFile || !isAbsolute(tokenFile))
      throw new Error(
        `Set the writer token file for ${repository} to an absolute path on the runner`
      );
    writerArgs = ["--writer-token-file", tokenFile];
  }
  const {
    gh,
    access,
    app: appSession,
  } = await openSession(
    [
      operation === "implement" ? "run" : operation,
      "--unattended",
      "--repo",
      checkout,
      "--codex-home",
      codexHome,
      ...writerArgs,
    ],
    { forwardedRequest: true }
  );
  if (!gh || !access)
    throw new Error("Forwarded requests require an unattended writer");
  if (usesApp && appSession?.repository !== repository)
    throw new Error(
      `The forwarded token was not minted for exactly ${repository}`
    );
  if (
    !usesApp &&
    (await gh(["api", "user", "--jq", ".login"])).trim() !== operator
  )
    throw new Error(
      "The forwarded writer credential must belong to the repository owner"
    );
  return consumeForwardedRequest({
    repository,
    operation,
    number: number ?? "",
    eventId: eventId ?? "",
    gh,
    prepare: () =>
      prepare(repository, checkout, {
        ...access,
        reject: usesApp ? access.reject : undefined,
      }),
  });
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  prepareForwardedRequest(process.env, openWriterSession)
    .then((consumed) => {
      process.stdout.write(consumed ? "true\n" : "false\n");
    })
    .catch((error) => {
      console.error(
        error instanceof Error
          ? error.message
          : "Forwarded request preparation failed"
      );
      process.exitCode = 1;
    });
}
