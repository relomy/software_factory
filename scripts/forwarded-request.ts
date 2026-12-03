import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { openWriterSession } from "../coordinator/cli.ts";
import {
  gitFileReader,
  loadFactoryConfig,
} from "../coordinator/factory-config.ts";
import { gitChildEnv } from "../coordinator/git-env.ts";
import { hostGit } from "../coordinator/host-git.ts";
import { gitFailureReason } from "../coordinator/push-output.ts";
import { isForwardedRequest, usesAppWriter } from "./forwarded-repos.ts";

const operator = "relomy";
export function fetchFailureMessage(repository: string) {
  return `Could not fetch forwarded source main with the factory writer credential; the writer token may lack access to ${repository}`;
}

function requestLabel(repository: string, operation: string) {
  if (!isForwardedRequest(repository, operation))
    throw new Error("Unsupported forwarded factory request");
  return `agent:${operation}`;
}

type RunGh = (args: string[]) => Promise<string>;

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
      await gh(["api", `repos/${repository}/pulls/${number}`])
    ) as PullRequest;
    return [pull.head, pull.base].every(
      ({ repo }) => repo?.full_name === repository
    );
  }
  async function currentRequestId() {
    const issue = JSON.parse(await gh(["api", issueEndpoint])) as Issue;
    if (
      issue.state !== "open" ||
      Boolean(issue.pull_request) !== (operation === "review") ||
      !issue.labels.some(({ name }) => name === label)
    )
      return undefined;
    if (operation === "review" && !(await isSameRepositoryPullRequest()))
      return undefined;

    const pages = JSON.parse(
      await gh(["api", `${issueEndpoint}/events`, "--paginate", "--slurp"])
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
  await gh(["api", `${issueEndpoint}/labels/${label}`, "--method", "DELETE"]);
  return true;
}

export async function prepareSourceCheckout(
  repository: string,
  checkout: string,
  access: {
    assertActive: (path: string) => void;
    env: NodeJS.ProcessEnv;
    reject?: (reason: string) => Error;
  }
) {
  const origin = `https://github.com/${repository}.git`;
  if (
    realpathSync(hostGit(checkout, "rev-parse", "--show-toplevel")) !==
      realpathSync(checkout) ||
    hostGit(checkout, "remote", "get-url", "--all", "origin") !== origin ||
    hostGit(checkout, "remote", "get-url", "--push", "--all", "origin") !==
      origin ||
    hostGit(checkout, "symbolic-ref", "HEAD") !== "refs/heads/main" ||
    hostGit(checkout, "status", "--porcelain")
  )
    throw new Error(
      "Forwarded source must be a clean main checkout with its canonical HTTPS origin"
    );

  access.assertActive(checkout);
  try {
    execFileSync(
      "git",
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        origin,
        "refs/heads/main:refs/remotes/origin/main",
      ],
      {
        cwd: checkout,
        env: { ...gitChildEnv(), ...access.env },
        stdio: "pipe",
      }
    );
  } catch (error) {
    const reason = gitFailureReason(error);
    if (
      access.reject &&
      (reason === "HTTP status 401" || reason === "HTTP credential rejection")
    )
      throw access.reject(reason);
    // The underlying error can contain the transport credential.
    // oxlint-disable-next-line eslint/preserve-caught-error -- Do not retain credential-bearing errors.
    throw new Error(fetchFailureMessage(repository));
  }
  hostGit(checkout, "merge", "--ff-only", "refs/remotes/origin/main");
  const commit = hostGit(checkout, "rev-parse", "refs/heads/main");
  if (commit !== hostGit(checkout, "rev-parse", "refs/remotes/origin/main"))
    throw new Error("Forwarded source local main differs from origin/main");
  await loadFactoryConfig(
    { commit },
    { readFileAtCommit: gitFileReader({ repositoryPath: checkout }) }
  );
}

export async function prepareForwardedRequest(
  {
    NUMBER: number,
    LABEL_EVENT_ID: eventId,
    TARGET_REPO: repository = "",
    OPERATION: operation = "",
    FORWARDED_CHECKOUT: checkout,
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
  if (!checkout || !isAbsolute(checkout) || !codexHome)
    throw new Error(
      `Set the checkout directory for ${repository} to an absolute path on the runner`
    );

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
