import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  keptStateDirectory,
  replay,
  withStateDirectory,
} from "./review-replay-cli.ts";
import { parseReplayArguments, replayReport } from "./review-replay.ts";

const needed = ["--out", "o.json", "--provider", "claude", "--model", "m"];

test("replay arguments take an optional --keep-state directory", () => {
  assert.equal(parseReplayArguments(needed).keepState, null);
  assert.equal(
    parseReplayArguments([...needed, "--keep-state", "/k"]).keepState,
    "/k",
  );
});

test("with a keep-state directory, a replay's state directory survives at <dir>/<owner>__<repo>-<n>", async () => {
  const keep = mkdtempSync(join(tmpdir(), "keep-state-test-"));
  try {
    let seen = "";
    await withStateDirectory(
      { repository: "relomy/software_factory", number: 7 },
      keep,
      async (directory) => {
        seen = directory;
        assert.equal(existsSync(directory), true);
      },
    );
    assert.equal(seen, join(keep, "relomy__software_factory-7"));
    assert.equal(existsSync(seen), true);
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
});

test("a kept state directory is not reused: a second replay of the same pull request is refused", async () => {
  const keep = mkdtempSync(join(tmpdir(), "keep-state-test-"));
  try {
    const entry = { repository: "a/b", number: 1 };
    await withStateDirectory(entry, keep, async () => {});
    await assert.rejects(
      withStateDirectory(entry, keep, async () => {}),
      /already exists: remove it or choose another directory/,
    );
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
});

test("without a keep-state directory, a replay's state directory is temporary and removed afterwards", async () => {
  let seen = "";
  await withStateDirectory(
    { repository: "a/b", number: 1 },
    null,
    async (directory) => {
      seen = directory;
      assert.equal(existsSync(directory), true);
    },
  );
  assert.equal(seen.startsWith(tmpdir()), true);
  assert.equal(existsSync(seen), false);
});

test("the saved report does not record the kept state path", () => {
  const options = parseReplayArguments([
    ...needed,
    "--keep-state",
    "/kept/state-path",
  ]);
  const saved = replayReport({
    options,
    promptRevision: "abc123",
    createdAt: "2026-01-01T00:00:00.000Z",
    entries: [],
  });
  assert.equal(JSON.stringify(saved).includes("/kept/state-path"), false);
});

test("a kept state directory name is unambiguous: a-b/c and a/b-c do not collide", () => {
  const one = keptStateDirectory("/k", { repository: "a-b/c", number: 1 });
  const other = keptStateDirectory("/k", { repository: "a/b-c", number: 1 });
  assert.notEqual(one, other);
  assert.equal(one, join("/k", "a-b__c-1"));
});

test("the top-level kept directory is created private (0700)", async () => {
  const parent = mkdtempSync(join(tmpdir(), "keep-state-test-"));
  try {
    const keep = join(parent, "kept");
    await withStateDirectory(
      { repository: "a/b", number: 1 },
      keep,
      async () => {},
    );
    assert.equal(statSync(keep).mode & 0o777, 0o700);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

function replayFixture() {
  const root = mkdtempSync(join(tmpdir(), "keep-state-test-"));
  const manifest = join(root, "manifest.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      schemaVersion: 1,
      pullRequests: [
        { repository: "a/b", number: 1, defects: [] },
        { repository: "a/b", number: 2, defects: [] },
      ],
    }),
  );
  const out = join(root, "report.json");
  const keep = join(root, "kept");
  const args = [
    ...needed.map((value) => (value === "o.json" ? out : value)),
    "--manifest",
    manifest,
    "--checkout",
    "a/b=/c",
    "--keep-state",
    keep,
  ];
  return { root, out, keep, args };
}

test("a replay with --keep-state keeps each state directory and its report does not hold the kept path", async (t) => {
  t.mock.method(console, "log", () => {});
  const { root, out, keep, args } = replayFixture();
  try {
    const given: string[] = [];
    await replay(args, async (reviewArguments) => {
      given.push(reviewArguments[reviewArguments.indexOf("--state-dir") + 1]!);
      return { code: 1, stdout: "refused" };
    });
    assert.deepEqual(given, [join(keep, "a__b-1"), join(keep, "a__b-2")]);
    for (const directory of given) assert.equal(existsSync(directory), true);
    const text = readFileSync(out, "utf8");
    assert.equal(text.includes(keep), false);
    assert.equal(text.includes("a__b-1"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replay refuses an existing kept state directory before any review starts", async (t) => {
  t.mock.method(console, "log", () => {});
  const { root, out, keep, args } = replayFixture();
  try {
    await replay(args, async () => ({ code: 1, stdout: "refused" }));
    rmSync(out);
    // Only the second pull request's directory is taken: the first review must not start either.
    rmSync(join(keep, "a__b-1"), { recursive: true });
    let started = 0;
    await assert.rejects(
      replay(args, async () => {
        started += 1;
        return { code: 1, stdout: "refused" };
      }),
      /remove it or choose another directory/,
    );
    assert.equal(started, 0);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(keep), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a kept state directory name needs no URL escaping", () => {
  const name = basename(
    keptStateDirectory("/k", {
      repository: "Re-lomy/soft_ware.factory",
      number: 12,
    }),
  );
  assert.match(name, /^[A-Za-z0-9._-]+$/);
});
