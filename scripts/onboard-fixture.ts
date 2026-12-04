// Test-only: a Source repository as GitHub reports it to the onboarding command, over the gh fake and the GitHub App
// fake, and the assertion that the command wrote nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fakeGh } from "../coordinator/gh-fake.ts";
import {
  fakeGithubApp,
  type FakeGithubAppOptions,
} from "../coordinator/github-app-fake.ts";
import { privateDirectory } from "../coordinator/writer-access-fixtures.ts";
import {
  OPERATOR,
  policiesHandler,
  type ActionsPolicy,
} from "./onboard-policy-fixture.ts";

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

interface Served {
  app?: FakeGithubAppOptions;
  config?: string | undefined;
  labels?: string[];
  secrets?: string[];
  /** The forwarder on the default branch; the canonical template by default, `undefined` for none. */
  forwarder?: string | undefined;
  /** Branches other than the default one, by name, each with its forwarder (`undefined` for none). */
  branches?: Record<string, string | undefined>;
  /** Open pull requests, by head branch. */
  pulls?: string[];
  /** gh calls (a substring of the joined arguments) that fail as GitHub refusing them. */
  fail?: string[];
  /** The repository's Actions policies, as `actionsPolicy` makes them; none by default. */
  policies?: ActionsPolicy[];
}

export const FORWARDER_PATH = ".github/workflows/factory-dispatch.yml";
export const TEMPLATE = await readFile(
  new URL("onboard/factory-dispatch.yml", import.meta.url),
  "utf8"
);
const HEAD = "c0ffee1234567890";

// gh's error for an HTTP failure, with the status the real runner parses from gh's output.
function httpError(status: number, message: string) {
  return Object.assign(
    new Error(`gh api failed (exit 1): ${message} (HTTP ${status})`),
    { status }
  );
}

// The forwarder as a repository holds it: the default branch, other branches and their open pull requests. Reads
// answer from that state and writes change it, so a second run sees the first run's writes.
function forwarderState(options: Served, refuse: (args: string[]) => boolean) {
  const files = new Map<string, string | undefined>([
    [HEAD, "forwarder" in options ? options.forwarder : TEMPLATE],
    ...Object.entries(options.branches ?? {}),
  ]);
  const pulls = (options.pulls ?? []).map((head, index) => ({
    number: 10 + index,
    head,
  }));
  const blobSha = (text: string) => `blob-${text.length}`;
  const body = (input: string | undefined) =>
    JSON.parse(input ?? "{}") as Record<string, string | undefined>;
  const handlers = {
    [`repos/${repository}/contents/${FORWARDER_PATH}`]: (
      args: string[],
      { input }: { input?: string }
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      if (args.includes("PUT")) {
        const { branch = "", content = "", sha } = body(input);
        const current = files.get(branch);
        if (sha !== (current === undefined ? undefined : blobSha(current)))
          return httpError(409, "sha does not match");
        files.set(branch, Buffer.from(content, "base64").toString("utf8"));
        return { content: { path: FORWARDER_PATH } };
      }
      const ref = /\?ref=(.+)$/u.exec(args[1] ?? "")?.[1] ?? "";
      const text = files.get(decodeURIComponent(ref));
      if (text === undefined) return httpError(404, "Not Found");
      return {
        sha: blobSha(text),
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      };
    },
    [`repos/${repository}/git/refs`]: (
      args: string[],
      { input }: { input?: string }
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const { ref = "", sha = "" } = body(input);
      const branch = ref.replace(/^refs\/heads\//u, "");
      if (files.has(branch)) return httpError(422, "Reference already exists");
      files.set(branch, files.get(sha));
      return { ref };
    },
    [`repos/${repository}/pulls`]: (
      args: string[],
      { input }: { input?: string }
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const url = (number: number) =>
        `https://github.com/${repository}/pull/${number}`;
      if (args.includes("POST")) {
        const pull = {
          number: 10 + pulls.length,
          head: body(input).head ?? "",
        };
        pulls.push(pull);
        return { number: pull.number, html_url: url(pull.number) };
      }
      const head = /[?&]head=[^:&]+:([^&]+)/u.exec(args[1] ?? "")?.[1];
      return pulls
        .filter((pull) => pull.head === decodeURIComponent(head ?? ""))
        .map(({ number }) => ({ number, html_url: url(number) }));
    },
    // Matched last, and only exactly: every other call on the repository has its own handler above.
    [`repos/${repository}`]: (args: string[]) =>
      args.length === 2 && args[1] === `repos/${repository}`
        ? { default_branch: "main" }
        : new Error(`unexpected gh call: ${args.join(" ")}`),
  };
  return { files, pulls, handlers };
}

// By default fully onboarded. Secrets are listed by name only: GitHub never returns a secret's value. The labels and
// secrets the command creates are listed on the next read, so a second run sees the first run's writes. `HOME` is a
// fresh private directory, so the shared dispatch token file is absent until `writeDispatchToken`.
export async function served(t: TestContext, options: Served = {}) {
  const app = fakeGithubApp(options.app ?? { installedOn: [repository] });
  const keyFile = await app.writeKey(await privateDirectory(t));
  const home = await privateDirectory(t);
  process.env.HOME = home;
  t.after(() => {
    if (RUNNER_HOME === undefined) delete process.env.HOME;
    else process.env.HOME = RUNNER_HOME;
  });
  const config = "config" in options ? options.config : VALID_CONFIG;
  const labels = new Set(options.labels ?? REQUEST_LABELS);
  const secrets = new Set(options.secrets ?? ["FACTORY_DISPATCH_TOKEN"]);
  // A write GitHub refuses, or the write applied to the fixture's state.
  const refuse = (args: string[]) =>
    (options.fail ?? []).some((call) => args.join(" ").includes(call));
  const write = (set: Set<string>) => (args: string[]) =>
    refuse(args)
      ? new Error(`gh ${args[0] ?? ""} failed (exit 1): HTTP 403`)
      : (set.add(args[2] ?? ""), "");
  const forwarder = forwarderState(options, refuse);
  const gh = fakeGh({
    "variable list --repo relomy/software_factory": [
      { name: "FACTORY_APP_CLIENT_ID", value: app.clientId },
      { name: "FACTORY_APP_SLUG", value: app.slug },
      { name: "FACTORY_APP_KEY_FILE", value: keyFile },
    ],
    [`repos/${repository}/commits/HEAD`]: { sha: HEAD },
    [`repos/${repository}/git/trees/${HEAD}`]: {
      tree:
        config === undefined
          ? [{ path: "README.md", type: "blob", sha: "b0" }]
          : [{ path: ".factory.json", type: "blob", sha: "b1" }],
    },
    [`repos/${repository}/git/blobs/b1`]: {
      encoding: "base64",
      content: Buffer.from(config ?? "").toString("base64"),
    },
    [`repos/${repository}/labels`]: () => [
      [...labels].map((name) => ({ name })),
    ],
    [`repos/${repository}/actions/secrets`]: () => [
      {
        total_count: secrets.size,
        secrets: [...secrets].map((name) => ({ name })),
      },
    ],
    [`repos/${repository}/actions/policies`]: policiesHandler({
      repository,
      policies: options.policies ?? [],
      refuse,
      httpError,
    }),
    "api user": (args: string[]) =>
      args.length === 2 ? OPERATOR : new Error(`unexpected gh call`),
    "label create": write(labels),
    "secret set": write(secrets),
    ...forwarder.handlers,
  });
  return {
    app,
    gh,
    fetch: app.fetch,
    home,
    forwarder: { files: forwarder.files, pulls: forwarder.pulls },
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
