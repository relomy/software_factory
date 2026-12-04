// Test-only: the operator's Source repositories as GitHub reports them to the onboarding command, over the gh fake
// and the GitHub App fake, and the assertion that the command wrote nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fakeGh } from "../coordinator/gh-fake.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { privateDirectory } from "../coordinator/writer-access-fixtures.ts";
import {
  forwarderState,
  HEAD,
  httpError,
  type ForwarderOptions,
} from "./onboard-forwarder-fixture.ts";
import {
  OPERATOR,
  policiesHandler,
  type ActionsPolicy,
} from "./onboard-policy-fixture.ts";

export { FORWARDER_PATH, TEMPLATE } from "./onboard-forwarder-fixture.ts";

export const repository = "relomy/served";
// Spelled out, not imported, so the test does not agree with the module by construction.
const REQUEST_LABELS = [
  "agent:implement",
  "agent:explore",
  "agent:review",
  "agent:in-progress",
  "agent:needs-attention",
];
const VALID_CONFIG = JSON.stringify({ checks: ["npm test"] });
// The runner's isolated `HOME`, restored after each test, however many fixtures the test made.
const RUNNER_HOME = process.env.HOME;

export interface Served extends ForwarderOptions {
  app?: FakeGithubAppOptions;
  config?: string | undefined;
  labels?: string[];
  secrets?: string[];
  /** gh calls (a substring of the joined arguments) that fail as GitHub refusing them. */
  fail?: string[];
  /** The repository's Actions policies, as `actionsPolicy` makes them; none by default. */
  policies?: ActionsPolicy[];
}

/** One of the operator's repositories in `servedAccount`. */
export interface AccountRepository extends Omit<Served, "app"> {
  /** Whether the App is installed on it; true by default. */
  installed?: boolean;
  archived?: boolean;
}

// One repository's gh handlers. Secrets are listed by name only: GitHub never returns a secret's value. The labels
// and secrets the command creates are listed on the next read, so a second run sees the first run's writes.
function repositoryHandlers(name: string, options: Served) {
  const config = "config" in options ? options.config : VALID_CONFIG;
  const labels = new Set(options.labels ?? REQUEST_LABELS);
  const secrets = new Set(options.secrets ?? ["FACTORY_DISPATCH_TOKEN"]);
  // A write GitHub refuses, or the write applied to the fixture's state.
  const refuse = (args: string[]) =>
    (options.fail ?? []).some((call) => args.join(" ").includes(call));
  const write = (args: string[]) => {
    if (refuse(args))
      return new Error(`gh ${args[0] ?? ""} failed (exit 1): HTTP 403`);
    if (!["label create", "secret set"].includes(args.slice(0, 2).join(" ")))
      return new Error(`unexpected gh call: ${args.join(" ")}`);
    (args[0] === "label" ? labels : secrets).add(args[2] ?? "");
    return "";
  };
  const forwarder = forwarderState(name, options, refuse);
  const handlers = {
    [`repos/${name}/commits/HEAD`]: { sha: HEAD },
    [`repos/${name}/git/trees/${HEAD}`]: {
      tree:
        config === undefined
          ? [{ path: "README.md", type: "blob", sha: "b0" }]
          : [{ path: ".factory.json", type: "blob", sha: "b1" }],
    },
    [`repos/${name}/git/blobs/b1`]: {
      encoding: "base64",
      content: Buffer.from(config ?? "").toString("base64"),
    },
    [`repos/${name}/labels`]: () => [
      [...labels].map((label) => ({ name: label })),
    ],
    [`repos/${name}/actions/secrets`]: () => [
      {
        total_count: secrets.size,
        secrets: [...secrets].map((secret) => ({ name: secret })),
      },
    ],
    [`repos/${name}/actions/policies`]: policiesHandler({
      repository: name,
      policies: options.policies ?? [],
      refuse,
      httpError,
    }),
    [`--repo ${name}`]: write,
    ...forwarder.handlers,
  };
  return {
    handlers,
    forwarder: { files: forwarder.files, pulls: forwarder.pulls },
  };
}

// The operator's repositories, as the operator's gh lists them, over one App installed on those not marked
// otherwise; each fully onboarded unless its options say otherwise. Names must not be prefixes of one another, since
// the gh fake matches substrings. `HOME` is a fresh private directory, so the shared dispatch token file is absent
// until `writeDispatchToken`.
export async function servedAccount(
  t: TestContext,
  repositories: Record<string, AccountRepository>,
  appOptions?: FakeGithubAppOptions
) {
  const names = Object.keys(repositories);
  const app = fakeGithubApp(
    appOptions ?? {
      installedOn: names.filter(
        (name) => repositories[name]?.installed !== false
      ),
    }
  );
  const keyFile = await app.writeKey(await privateDirectory(t));
  const home = await privateDirectory(t);
  process.env.HOME = home;
  t.after(() => {
    if (RUNNER_HOME === undefined) delete process.env.HOME;
    else process.env.HOME = RUNNER_HOME;
  });
  const each = names.map((name) =>
    repositoryHandlers(name, repositories[name] ?? {})
  );
  const gh = fakeGh({
    // Before `api user`, which this call's arguments also contain.
    "user/repos": [
      names.map((name) => ({
        full_name: name,
        archived: repositories[name]?.archived ?? false,
      })),
    ],
    "variable list --repo relomy/software_factory": [
      { name: "FACTORY_APP_CLIENT_ID", value: app.clientId },
      { name: "FACTORY_APP_SLUG", value: app.slug },
      { name: "FACTORY_APP_KEY_FILE", value: keyFile },
    ],
    "api user": (args: string[]) =>
      args.length === 2 ? OPERATOR : new Error(`unexpected gh call`),
    ...(Object.fromEntries(
      each.flatMap(({ handlers }) => Object.entries(handlers))
    ) as NonNullable<Parameters<typeof fakeGh>[0]>),
  });
  const forwarders = Object.fromEntries(
    names.map((name, index) => [name, each[index]?.forwarder])
  );
  return { app, gh, fetch: app.fetch, home, forwarders };
}

// One repository, `repository`, fully onboarded by default.
export async function served(t: TestContext, options: Served = {}) {
  const { forwarders, ...account } = await servedAccount(
    t,
    { [repository]: options },
    options.app ?? { installedOn: [repository] }
  );
  return {
    ...account,
    forwarder: forwarders[repository] ?? { files: new Map(), pulls: [] },
  };
}

// The shared dispatch token file in the fixture's `HOME`, holding a value made up here: never a literal in a fixture.
export async function writeDispatchToken(home: string, mode = 0o600) {
  const value = `github_pat_${randomBytes(30).toString("base64url")}`;
  const directory = join(home, ".config", "software-factory");
  await mkdir(directory, { recursive: true });
  const file = join(directory, "dispatch-token");
  await writeFile(file, `${value}\n`, { mode });
  await chmod(file, mode);
  return value;
}

// Forgets the calls made so far, so `assertNoWrites` judges only what comes next.
export function forgetCalls({ app, gh }: Awaited<ReturnType<typeof served>>) {
  gh.calls.splice(0);
  app.requests.splice(0);
}

// Every gh call is a read, and the App's only request that is not a GET is the token exchange, which writes nothing
// to the repository.
export function assertNoWrites({
  app,
  gh,
}: Awaited<ReturnType<typeof served>>) {
  for (const { args } of gh.calls) {
    assert.ok(
      ["api", "variable"].includes(args[0] ?? "") &&
        !args.some((arg) =>
          ["--method", "-X", "-f", "-F", "--field", "--input"].includes(arg)
        ) &&
        (args[0] !== "variable" || args[1] === "list"),
      `gh write: ${args.join(" ")}`
    );
  }
  for (const { method, path } of app.requests)
    assert.ok(
      method === "GET" ||
        /^\/app\/installations\/\d+\/access_tokens$/u.test(path),
      `App write: ${method} ${path}`
    );
}
