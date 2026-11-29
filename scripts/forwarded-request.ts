import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultStateDirectory } from "../coordinator/engine.ts";
import {
  gitFileReader,
  loadFactoryConfig,
} from "../coordinator/factory-config.mjs";
import { createGhRunner } from "../coordinator/gh.mjs";
import { gitChildEnv } from "../coordinator/git-env.mjs";
import { hostGit } from "../coordinator/host-git.mjs";
import { writerAccess } from "../coordinator/writer-access.mjs";

const operator = "relomy";
// The "Validate the request" step of factory.yml admits the same pairs.
const forwardedRequests = new Set([
  "relomy/dk_dashboard:implement",
  "relomy/dk_dashboard:explore",
  "relomy/dk_dashboard:review",
  "relomy/dk_results:explore",
]);
function requestLabel(repository: string, operation: string) {
  if (!forwardedRequests.has(`${repository}:${operation}`))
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

async function prepareSourceCheckout(
  repository: string,
  checkout: string,
  access: { assertActive: (path: string) => void; env: NodeJS.ProcessEnv }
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
  } catch {
    // The underlying error can contain the transport credential.
    // oxlint-disable-next-line eslint/preserve-caught-error -- Do not retain credential-bearing errors.
    throw new Error(
      "Could not fetch forwarded source main with the factory writer credential"
    );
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

async function main({
  NUMBER: number,
  LABEL_EVENT_ID: eventId,
  TARGET_REPO: repository = "",
  OPERATION: operation = "",
  FORWARDED_CHECKOUT: checkout,
  FORWARDED_WRITER_TOKEN_FILE: tokenFile,
  FACTORY_CODEX_HOME: codexHome,
}: NodeJS.ProcessEnv) {
  requestLabel(repository, operation);
  if (
    !checkout ||
    !isAbsolute(checkout) ||
    !tokenFile ||
    !isAbsolute(tokenFile) ||
    !codexHome
  )
    throw new Error(
      `Set the checkout and writer token file variables for ${repository} to absolute paths on the runner`
    );

  const session = await writerAccess(
    [
      operation === "implement" ? "run" : operation,
      "--unattended",
      "--writer-token-file",
      tokenFile,
      "--repo",
      checkout,
      "--codex-home",
      codexHome,
    ],
    {
      gh: createGhRunner(),
      stateDirectory: defaultStateDirectory(),
      preflight: undefined,
    }
  );
  const gh = session.gh as RunGh | undefined;
  const { access } = session;
  if (
    !gh ||
    !access ||
    (await gh(["api", "user", "--jq", ".login"])).trim() !== operator
  )
    throw new Error(
      "The forwarded writer credential must belong to the repository owner"
    );
  const consumed = await consumeForwardedRequest({
    repository,
    operation,
    number: number ?? "",
    eventId: eventId ?? "",
    gh,
    prepare: () => prepareSourceCheckout(repository, checkout, access),
  });
  process.stdout.write(consumed ? "true\n" : "false\n");
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.env).catch((error) => {
    console.error(
      error instanceof Error
        ? error.message
        : "Forwarded request preparation failed"
    );
    process.exitCode = 1;
  });
}
