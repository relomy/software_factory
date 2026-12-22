// Test-only: the operator's Source repositories as GitHub reports them to the onboarding command, over the gh fake
// and the GitHub App fake, and the assertion that the command wrote nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fakeGh } from "../coordinator/gh-fake.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { privateDirectory } from "../coordinator/writer-session-fixtures.ts";
import {
  forwarderState,
  HEAD,
  httpError,
  type ForwarderOptions,
  type StoredCommit,
} from "./onboard-forwarder-fixture.ts";
import {
  OPERATOR,
  policiesHandler,
  type ActionsPolicy,
} from "./onboard-policy-fixture.ts";

export {
  dispatchTarget,
  FORWARDER_PATH,
  TEMPLATE,
} from "./onboard-forwarder-fixture.ts";

export const repository = "relomy/served";
// Spelled out, not imported, so the test does not agree with the module by construction.
export interface FixtureLabel {
  name: string;
  color: string;
  /** GitHub answers `null` for a label without a description. */
  description: string | null;
}
export const TABLE: (FixtureLabel & { description: string })[] = [
  {
    name: "agent:implement",
    color: "fb8c00",
    description: "Request: the factory implements this issue",
  },
  {
    name: "agent:explore",
    color: "8250df",
    description: "Request: the factory explores this issue",
  },
  {
    name: "agent:review",
    color: "1d76db",
    description: "Request: the factory reviews this pull request",
  },
  {
    name: "agent:update-branch",
    color: "0e8a16",
    description:
      "Request: the factory brings this pull request up to date with its base",
  },
  {
    name: "agent:in-progress",
    color: "fbca04",
    description: "The factory is working on this",
  },
  {
    name: "agent:needs-attention",
    color: "d93f0b",
    description: "A factory run ended and needs the owner's attention",
  },
  {
    name: "needs-triage",
    color: "f9d0c4",
    description: "Maintainer needs to evaluate this ticket",
  },
  {
    name: "needs-info",
    color: "d876e3",
    description: "Waiting on the reporter for more information",
  },
  {
    name: "ready-for-agent",
    color: "0e8a16",
    description: "Fully specified and ready for an agent run",
  },
  {
    name: "needs-decision",
    color: "5319e7",
    description:
      "The owner decides, closes as completed, or rewrites the issue",
  },
  {
    name: "parked",
    color: "bfd4f2",
    description:
      "Not now: stays open, and no one works on it until the owner asks",
  },
  {
    name: "architecture",
    color: "006b75",
    description: "Architecture review or proposal",
  },
];
const VALID_CONFIG = JSON.stringify({ checks: ["npm test"] });

export interface Served extends ForwarderOptions {
  app?: FakeGithubAppOptions;
  config?: string | undefined;
  /** A name stands for the label as the table has it; an object for one that may differ. */
  labels?: (string | FixtureLabel)[];
  secrets?: string[];
  /** gh calls (a substring of the joined arguments) that fail as GitHub refusing them. */
  fail?: string[];
  /** No commit yet: GitHub answers the default branch's head with 409. */
  empty?: boolean;
  /** The repository's Actions policies, as `actionsPolicy` makes them; none by default. */
  policies?: ActionsPolicy[];
}

/** One of the operator's repositories in `servedAccount`. */
export interface AccountRepository extends Omit<Served, "app"> {
  /** Whether the App is installed on it; true by default. */
  installed?: boolean;
  archived?: boolean;
  /** A failing status for the App's installation lookup on this repository alone. */
  lookupStatus?: number;
}

// One repository's gh handlers. Secrets are listed by name only: GitHub never returns a secret's value. The labels
// and secrets the command creates are listed on the next read, so a second run sees the first run's writes.
function repositoryHandlers(name: string, options: Served) {
  const config = "config" in options ? options.config : VALID_CONFIG;
  const labels = new Map<string, FixtureLabel>(
    (options.labels ?? TABLE).map((label) => {
      const full =
        typeof label === "string"
          ? (TABLE.find((known) => known.name === label) ?? {
              name: label,
              color: "ededed",
              description: "",
            })
          : label;
      return [full.name, full];
    }),
  );
  const secrets = new Set(options.secrets ?? ["FACTORY_DISPATCH_TOKEN"]);
  // A write GitHub refuses, or the write applied to the fixture's state.
  const refuse = (args: string[]) =>
    (options.fail ?? []).some((call) => args.join(" ").includes(call));
  const write = (args: string[]) => {
    if (refuse(args))
      return new Error(`gh ${args[0] ?? ""} failed (exit 1): HTTP 403`);
    const call = args.slice(0, 2).join(" ");
    if (!["label create", "label edit", "secret set"].includes(call))
      return new Error(`unexpected gh call: ${args.join(" ")}`);
    if (args[0] !== "label") secrets.add(args[2] ?? "");
    else {
      const flag = (option: string) => args[args.indexOf(option) + 1] ?? "";
      const labelName = args[2] ?? "";
      const known = labels.get(labelName);
      if (call === "label edit" && !known)
        return new Error(`gh label edit: no label ${labelName}`);
      labels.set(labelName, {
        name: labelName,
        color: flag("--color") || (known?.color ?? ""),
        description: args.includes("--description")
          ? flag("--description")
          : (known?.description ?? ""),
      });
    }
    return "";
  };
  const forwarder = forwarderState(name, options, refuse);
  const handlers = {
    [`repos/${name}/commits/HEAD`]: (args: string[]) => {
      if (options.empty) return httpError(409, "Git Repository is empty.");
      return refuse(args) ? httpError(502, "Server Error") : { sha: HEAD };
    },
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
    [`repos/${name}/labels`]: (args: string[]) =>
      refuse(args) ? httpError(502, "Server Error") : [[...labels.values()]],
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
    forwarder: {
      files: forwarder.files,
      pulls: forwarder.pulls,
      refs: forwarder.refs,
      commits: forwarder.commits,
      trees: forwarder.trees,
    },
  };
}

// The operator's repositories, as the operator's gh lists them, over one App installed on those not marked
// otherwise; each fully onboarded unless its options say otherwise. Names must not be prefixes of one another, since
// the gh fake matches substrings. The shared dispatch token file, `dispatchTokenFile`, is in a fresh private
// directory, absent until `writeDispatchToken`.
export async function servedAccount(
  t: TestContext,
  repositories: Record<string, AccountRepository>,
  appOptions?: FakeGithubAppOptions,
) {
  const names = Object.keys(repositories);
  const app = fakeGithubApp(
    appOptions ?? {
      installedOn: names.filter(
        (name) => repositories[name]?.installed !== false,
      ),
    },
  );
  const keyFile = await app.writeKey(await privateDirectory(t));
  const dispatchTokenFile = join(
    await privateDirectory(t),
    "config",
    "dispatch-token",
  );
  const each = names.map((name) =>
    repositoryHandlers(name, repositories[name] ?? {}),
  );
  // Onboarding runs under the operator's own `gh` login, which has no App-session stop, and the tests read a failed
  // repository lookup beside the successful ones: the fake keeps answering.
  const gh = fakeGh(
    {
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
        each.flatMap(({ handlers }) => Object.entries(handlers)),
      ) as NonNullable<Parameters<typeof fakeGh>[0]>),
    },
    { keepsGoingAfterFailure: true },
  );
  const forwarders = Object.fromEntries(
    names.map((name, index) => [name, each[index]?.forwarder] as const),
  );
  // The App fake fails every lookup or none; a repository's `lookupStatus` fails its own.
  const fetch: typeof app.fetch = async (input, init) => {
    const lookup = /^https:\/\/api\.github\.com\/repos\/(.+)\/installation$/u;
    const name = lookup.exec(String(input))?.[1] ?? "";
    const status = repositories[name]?.lookupStatus;
    if (status)
      return new Response(JSON.stringify({ message: "Failure" }), { status });
    return app.fetch(input, init);
  };
  return { app, gh, fetch, dispatchTokenFile, keyFile, forwarders };
}

// One repository, `repository`, fully onboarded by default.
export async function served(t: TestContext, options: Served = {}) {
  const { forwarders, ...account } = await servedAccount(
    t,
    { [repository]: options },
    options.app ?? { installedOn: [repository] },
  );
  return {
    ...account,
    forwarder: forwarders[repository] ?? {
      files: new Map<string, string | undefined>(),
      pulls: [],
      refs: new Map<string, string>(),
      commits: new Map<string, StoredCommit>(),
      trees: new Map<string, Map<string, string>>(),
    },
  };
}

// The fixture's shared dispatch token file, holding a value made up here: never a literal in a fixture.
export async function writeDispatchToken(
  file: string,
  mode = 0o600,
  value = `github_pat_${randomBytes(30).toString("base64url")}`,
) {
  await mkdir(dirname(file), { recursive: true });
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
          ["--method", "-X", "-f", "-F", "--field", "--input"].includes(arg),
        ) &&
        (args[0] !== "variable" || args[1] === "list"),
      `gh write: ${args.join(" ")}`,
    );
  }
  for (const { method, path } of app.requests)
    assert.ok(
      method === "GET" ||
        /^\/app\/installations\/\d+\/access_tokens$/u.test(path),
      `App write: ${method} ${path}`,
    );
}

/** The table's labels with the given fields changed, by label name. */
export function drifted(patches: Record<string, Partial<FixtureLabel>>) {
  const labels: FixtureLabel[] = [];
  for (const label of TABLE) labels.push({ ...label, ...patches[label.name] });
  return labels;
}
