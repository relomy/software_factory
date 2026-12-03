// The Explore command entry with the production GitHub adapter over a fake `gh` and, for the GitHub App writer, a
// fake GitHub App API: which credential reaches `gh`, which identity is saved, printed and posted, and which
// failures stop the run before any GitHub write.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./cli.ts";
import { createExploreGithub } from "./explore.ts";
import { exploreFixture } from "./explore-publish-fixtures.ts";

interface GhCall {
  args: string[];
  env?: Record<string, string>;
  input?: string;
}

const postedBody = (call: GhCall) =>
  (JSON.parse(call.input!) as { body: string }).body;

// A fake `gh` for one Explore issue: the issue, its comments, the posted report and the writer login.
function fakeExploreGh(repo: string, login: string) {
  const calls: GhCall[] = [];
  const gh = async (
    args: string[],
    options: { env?: Record<string, string>; input?: string } = {}
  ) => {
    calls.push({ args, env: options.env, input: options.input });
    if (args[1] === "user") return login;
    if (args.includes("POST")) return JSON.stringify({ id: 501 });
    if (args.includes("--paginate")) return JSON.stringify([[]]);
    if (args[1] === `repos/${repo}/issues/9`)
      return JSON.stringify({
        number: 9,
        title: "Parser",
        body: "Why?",
        comments: 0,
      });
    throw new Error(`unexpected gh call ${args.join(" ")}`);
  };
  return { gh, calls };
}

test("an attended Explore with no writer configuration posts as the operator's gh login", async (t) => {
  const f = await exploreFixture(t);
  const { gh, calls } = fakeExploreGh("owner/project", "operator");
  // Attended Explore builds the production adapter with its own default `gh`; bind the fake to it.
  assert.equal(
    await main(f.args, {
      ...f.dependencies,
      createExploreGithub: (options) => createExploreGithub({ ...options, gh }),
    }),
    0
  );
  const saved = await f.saved();
  assert.deepEqual(saved.writerIdentity, {
    mode: "gh-fallback",
    login: "operator",
  });
  assert.equal(saved.publication.status, "published");
  assert.ok(calls.some((call) => call.args[1] === "user"));
  assert.ok(calls.every((call) => call.env?.GH_TOKEN === undefined));
  const posted = calls.find((call) => call.args.includes("POST"))!;
  assert.match(
    postedBody(posted),
    /Writer: \{"mode":"gh-fallback","login":"operator"\}/u
  );
});
