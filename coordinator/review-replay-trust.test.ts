// `review --replay` trust under a session that is not the App's: `FACTORY_APP_SLUG` names the one bot a replay trusts.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sessionTrust } from "./cli.ts";
import {
  runCli,
  SAVED_ID,
  withReviewRequest,
} from "./review-request-fixture.ts";
import type { ReviewRequestDeps } from "./review-request-fixture.ts";
import { keepTrusted, type TrustPolicy } from "./trusted-text.ts";

const stateDirectory = () => mkdtemp(join(tmpdir(), "replay-trust-state-"));

async function replayAs(
  author: { login: string; type: string },
  { replay = true, slug }: { replay?: boolean; slug?: string },
) {
  let result: Awaited<ReturnType<typeof runCli>> | undefined;
  await withReviewRequest({}, async (fixture) => {
    const { deps } = fixture;
    const gh = async (args: string[]) => {
      if (args[0] === "pr")
        return JSON.stringify({
          number: 7,
          url: "https://github.com/o/r/pull/7",
          isDraft: true,
          state: "OPEN",
          headRefName: `factory/${SAVED_ID}`,
          headRefOid: fixture.prHead,
          baseRefName: "main",
          isCrossRepository: false,
          title: "t",
          body: `Summary\n\n<!-- software-factory-run:${SAVED_ID} -->\nCloses #999\n`,
        });
      return JSON.stringify({ user: author });
    };
    const production = deps;
    const env = slug === undefined ? {} : { FACTORY_APP_SLUG: slug };
    result = await runCli(
      fixture.args(
        "--state-dir",
        await stateDirectory(),
        ...(replay ? ["--replay"] : []),
      ),
      { ...production, gh, env } as ReviewRequestDeps,
    );
  });
  assert.ok(result);
  return result;
}

const refusedAsUntrusted = (out: { code?: number; err: string[] }) =>
  out.code === 4 && out.err.join("\n").includes("not an owner, a collaborator");

test("a replay under a non-App session trusts the Bot login <slug>[bot] when FACTORY_APP_SLUG is set", async () => {
  const bot = { login: "factory-app[bot]", type: "Bot" };
  assert.equal(
    refusedAsUntrusted(await replayAs(bot, { slug: "factory-app" })),
    false,
  );
});

test("the same login with type User is refused, and so is the bot without the slug", async () => {
  assert.equal(
    refusedAsUntrusted(
      await replayAs(
        { login: "factory-app[bot]", type: "User" },
        { slug: "factory-app" },
      ),
    ),
    true,
  );
  assert.equal(
    refusedAsUntrusted(
      await replayAs({ login: "factory-app[bot]", type: "Bot" }, {}),
    ),
    true,
  );
});

test("a non-replay review under a non-App session trusts no bot by slug, and a replay under the App session keeps the App's own login", async () => {
  const noApp = { mode: "gh-fallback" as const };
  const bot = { login: "factory-app[bot]", type: "Bot" };
  const slug = { FACTORY_APP_SLUG: "factory-app" };
  const kept = (policy: TrustPolicy) =>
    keepTrusted([1], () => bot, policy).kept.length === 1;
  assert.equal(
    kept(await sessionTrust(noApp, { replay: false, env: slug })),
    false,
  );
  assert.equal(
    kept(await sessionTrust(noApp, { replay: true, env: slug })),
    true,
  );
  assert.equal(
    kept(await sessionTrust(noApp, { replay: true, env: {} })),
    false,
  );
  const app = {
    mode: "github-app" as const,
    identity: async () => ({ mode: "github-app", login: "other-app[bot]" }),
  };
  assert.deepEqual(await sessionTrust(app, { replay: true, env: slug }), {
    appLogin: "other-app[bot]",
  });
});
