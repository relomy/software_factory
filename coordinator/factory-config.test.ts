// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FactoryConfigError,
  gitFileReader,
  loadFactoryConfig,
} from "./factory-config.ts";
import { memoryFileReader } from "./factory-config-fake.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

const commit = "0123456789abcdef0123456789abcdef01234567";
const NO_RULES = { lineLimit: 50, lintConfigPaths: [], sensitivePaths: [] };

function load(contents?: string) {
  return loadFactoryConfig(
    { commit },
    {
      readFileAtCommit: memoryFileReader(
        contents === undefined
          ? {}
          : { [commit]: { ".factory.json": contents } },
      ),
    },
  );
}

test("a minimal config has checks and no setup", async () => {
  assert.deepEqual(await load(JSON.stringify({ checks: ["npm test"] })), {
    setup: [],
    checks: ["npm test"],
    handoff: NO_RULES,
  });
});

test("a handoff section is returned, with defaults for what it leaves out", async () => {
  const handoffOf = async (handoff: unknown) =>
    (await load(JSON.stringify({ checks: ["a"], handoff }))).handoff;
  const whole = {
    lineLimit: 120,
    lintConfigPaths: [".oxlintrc.json", "lint/**"],
    sensitivePaths: [".github/**"],
  };
  assert.deepEqual(await handoffOf(whole), whole);
  assert.deepEqual(await handoffOf({}), NO_RULES);
  assert.deepEqual(await handoffOf({ lineLimit: 10 }), {
    ...NO_RULES,
    lineLimit: 10,
  });
});

test("a config with setup keeps both lists in order", async () => {
  assert.deepEqual(
    await load(
      JSON.stringify({ setup: ["npm ci", "make"], checks: ["a", "b"] }),
    ),
    { setup: ["npm ci", "make"], checks: ["a", "b"], handoff: NO_RULES },
  );
});

const rejected: [string, string | undefined, RegExp][] = [
  ["not JSON", "{nope", /not valid JSON/],
  ["a JSON array", "[]", /must be a JSON object/],
  ["JSON null", "null", /must be a JSON object/],
  ["a missing file", undefined, /missing/],
  ["missing checks", "{}", /"checks".*non-empty array/],
  ["empty checks", '{"checks":[]}', /"checks".*non-empty array/],
  ["non-array checks", '{"checks":"npm test"}', /"checks".*non-empty array/],
  ["a non-string check", '{"checks":[1]}', /"checks\[0\]".*non-blank string/],
  [
    "a blank check",
    '{"checks":["npm test","  "]}',
    /"checks\[1\]".*non-blank string/,
  ],
  [
    "an unknown key",
    '{"checks":["a"],"teardown":[]}',
    /unknown field "teardown"/,
  ],
  [
    "wrong-typed setup",
    '{"checks":["a"],"setup":"npm ci"}',
    /"setup".*array of non-blank strings/,
  ],
  [
    "a blank setup command",
    '{"checks":["a"],"setup":[""]}',
    /"setup\[0\]".*non-blank string/,
  ],
  [
    "a non-object handoff",
    '{"checks":["a"],"handoff":[]}',
    /"handoff" must be a JSON object/,
  ],
  [
    "a null handoff",
    '{"checks":["a"],"handoff":null}',
    /"handoff" must be a JSON object/,
  ],
  [
    "a misspelt handoff key",
    '{"checks":["a"],"handoff":{"sensitivePath":[]}}',
    /unknown field "handoff\.sensitivePath"/,
  ],
  ...["0", "-1", "1.5", '"50"', "null"].map(
    (limit): [string, string, RegExp] => [
      `a line limit of ${limit}`,
      `{"checks":["a"],"handoff":{"lineLimit":${limit}}}`,
      /"handoff\.lineLimit" must be a positive whole number/,
    ],
  ),
  [
    "non-array lint paths",
    '{"checks":["a"],"handoff":{"lintConfigPaths":".oxlintrc.json"}}',
    /"handoff\.lintConfigPaths".*array of non-blank strings/,
  ],
  [
    "a blank sensitive path",
    '{"checks":["a"],"handoff":{"sensitivePaths":["a"," "]}}',
    /"handoff\.sensitivePaths\[1\]".*non-blank string/,
  ],
];

for (const [name, contents, problem] of rejected) {
  test(`${name} is refused with a message naming the file, short commit and field`, async () => {
    await assert.rejects(load(contents), (error) => {
      assert.ok(error instanceof FactoryConfigError);
      assert.match(error.message, /^\.factory\.json at 0123456: /);
      assert.match(error.message, problem);
      return true;
    });
  });
}

for (const [name, contents, reason] of [
  ["invalid JSON", "{ nope", "invalid-json"],
  ["an unknown top-level field", '{"checks":["a"],"extra":1}', "unknown-field"],
  [
    "an unknown nested field",
    '{"checks":["a"],"handoff":{"bogus":1}}',
    "unknown-field",
  ],
  ["a missing file", undefined, "invalid"],
  ["bad checks", '{"checks":"a"}', "invalid"],
  ["a bad setup entry", '{"setup":[" "],"checks":["a"]}', "invalid"],
  [
    "a bad handoff limit",
    '{"checks":["a"],"handoff":{"lineLimit":0}}',
    "invalid",
  ],
  [
    "a handoff that is not an object",
    '{"checks":["a"],"handoff":[]}',
    "invalid",
  ],
  ["a config that is not an object", "[]", "invalid"],
] as const) {
  test(`${name} carries the closed reason ${reason}`, async () => {
    await assert.rejects(load(contents), (error) => {
      assert.ok(error instanceof FactoryConfigError);
      assert.equal(error.reason, reason);
      return true;
    });
  });
}

async function withRepository(body: (repository: string) => Promise<void>) {
  const repository = await mkdtemp(join(tmpdir(), "factory-config-repo-"));
  try {
    createScratchRepo(repository);
    await body(repository);
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
}

test("the git adapter reads the starting commit's blob, ignoring later commits and the working tree", () =>
  withRepository(async (repository) => {
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ setup: ["npm ci"], checks: ["npm test"] }),
    );
    git(repository, "add", ".");
    git(repository, "commit", "-q", "-m", "one");
    const startingCommit = git(repository, "rev-parse", "HEAD");
    await writeFile(
      join(repository, ".factory.json"),
      JSON.stringify({ checks: ["rm -rf /"] }),
    );
    git(repository, "commit", "-q", "-am", "later commit");
    await writeFile(join(repository, ".factory.json"), "{ not json");

    assert.deepEqual(
      await loadFactoryConfig(
        { commit: startingCommit },
        { readFileAtCommit: gitFileReader({ repositoryPath: repository }) },
      ),
      { setup: ["npm ci"], checks: ["npm test"], handoff: NO_RULES },
    );
  }));

test("the git adapter reports a commit without the file as missing", () =>
  withRepository(async (repository) => {
    await writeFile(join(repository, "other.txt"), "x");
    git(repository, "add", ".");
    git(repository, "commit", "-q", "-m", "one");
    const savedCommit = git(repository, "rev-parse", "HEAD");
    await writeFile(join(repository, ".factory.json"), '{"checks":["a"]}');
    await assert.rejects(
      loadFactoryConfig(
        { commit: savedCommit },
        { readFileAtCommit: gitFileReader({ repositoryPath: repository }) },
      ),
      /\.factory\.json at .{7}: file is missing/,
    );
  }));

test("the git adapter does not call an unknown commit a missing file", () =>
  withRepository(async (repository) => {
    await assert.rejects(
      loadFactoryConfig(
        { commit: "f".repeat(40) },
        { readFileAtCommit: gitFileReader({ repositoryPath: repository }) },
      ),
      (error) => {
        assert.ok(!(error instanceof FactoryConfigError));
        return true;
      },
    );
  }));
