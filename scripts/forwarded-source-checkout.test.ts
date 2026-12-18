import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createMissingCheckout,
  describeLimit,
  prepareSourceCheckout,
  standardCheckoutPath,
} from "./forwarded-request.ts";
import { createScratchRepo, git } from "./test-support/scratch-git-repo.ts";

test("the standard checkout path is the home directory plus owner/repo", () => {
  assert.equal(
    standardCheckoutPath("relomy/dk_results", "/Users/operator"),
    "/Users/operator/.local/share/software-factory/checkouts/relomy/dk_results",
  );
  for (const home of [undefined, "", "relative/home", "/Users/a\nb"])
    assert.throws(
      () => standardCheckoutPath("relomy/dk_results", home),
      /home directory/u,
    );
});

function scratchDirectory(t: TestContext) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "forwarded-source-checkout-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a missing checkout is created on main with the canonical origin, and a second call leaves it alone", (t) => {
  const repository = "relomy/dk_results";
  const origin = `https://github.com/${repository}.git`;
  const checkout = join(scratchDirectory(t), "checkouts", repository);

  createMissingCheckout(repository, checkout);
  assert.equal(git(checkout, "rev-parse", "--show-toplevel"), checkout);
  assert.equal(git(checkout, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git(checkout, "remote"), "origin");
  assert.equal(git(checkout, "remote", "get-url", "--all", "origin"), origin);
  assert.equal(
    git(checkout, "remote", "get-url", "--push", "--all", "origin"),
    origin,
  );
  assert.equal(git(checkout, "status", "--porcelain"), "");
  assert.deepEqual(readdirSync(dirname(checkout)), ["dk_results"]);

  writeFileSync(join(checkout, "marker"), "kept\n");
  git(checkout, "remote", "set-url", "origin", "https://example.invalid/x");
  createMissingCheckout(repository, checkout);
  assert.equal(readFileSync(join(checkout, "marker"), "utf8"), "kept\n");
  assert.equal(
    git(checkout, "remote", "get-url", "origin"),
    "https://example.invalid/x",
  );
});

test("a checkout that cannot be put in place leaves neither the checkout nor its temporary folder", (t) => {
  const root = scratchDirectory(t);
  const checkout = join(root, "checkouts", "relomy", "dk_results");
  mkdirSync(dirname(checkout), { recursive: true });
  // A dangling symlink is "missing" to existsSync, but a folder cannot be renamed over it.
  symlinkSync(join(root, "nowhere"), checkout);

  assert.throws(() => createMissingCheckout("relomy/dk_results", checkout));
  assert.deepEqual(readdirSync(dirname(checkout)), ["dk_results"]);
  assert.ok(lstatSync(checkout).isSymbolicLink());
});

// A created checkout whose canonical origin the access environment redirects to a local upstream: no network.
function createdCheckout(t: TestContext) {
  const repository = "relomy/dk_results";
  const root = scratchDirectory(t);
  const upstream = createScratchRepo(join(root, "upstream"));
  writeFileSync(
    join(upstream, ".factory.json"),
    JSON.stringify({ setup: ["npm ci"], checks: ["npm test"] }),
  );
  git(upstream, "add", ".");
  git(upstream, "commit", "-qm", "seed");
  const checkout = join(root, "checkouts", repository);
  createMissingCheckout(repository, checkout);
  const activeChecks: string[] = [];
  const access = {
    assertActive: (path: string) => {
      activeChecks.push(path);
    },
    env: {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${repository}.git`,
    },
    reject: () => assert.fail("a local upstream is not a credential rejection"),
  };
  const prepare = () => prepareSourceCheckout(repository, checkout, access);
  return { upstream, checkout, activeChecks, prepare };
}

test("the fetch fills a created checkout's empty main and fast-forwards it on later requests", async (t) => {
  const { upstream, checkout, activeChecks, prepare } = createdCheckout(t);
  await prepare();
  assert.deepEqual(activeChecks, [checkout]);
  assert.equal(
    git(checkout, "rev-parse", "main"),
    git(upstream, "rev-parse", "main"),
  );
  assert.equal(git(checkout, "status", "--porcelain"), "");
  assert.ok(readFileSync(join(checkout, ".factory.json"), "utf8"));

  git(upstream, "commit", "--allow-empty", "-qm", "later");
  await prepare();
  assert.equal(
    git(checkout, "rev-parse", "main"),
    git(upstream, "rev-parse", "main"),
  );
});

for (const [name, spoil] of [
  [
    "a dirty checkout",
    (checkout: string) => writeFileSync(join(checkout, "stray"), "x"),
  ],
  [
    "a checkout off main",
    (checkout: string) => git(checkout, "switch", "-qc", "other"),
  ],
  [
    "a non-canonical origin",
    (checkout: string) =>
      git(checkout, "remote", "set-url", "origin", "https://example.invalid/x"),
  ],
  [
    "a second push URL",
    (checkout: string) =>
      git(
        checkout,
        "remote",
        "set-url",
        "--add",
        "--push",
        "origin",
        "https://github.com/relomy/other.git",
      ),
  ],
] as const)
  test(`${name} is refused before the fetch on a later request`, async (t) => {
    const { checkout, activeChecks, prepare } = createdCheckout(t);
    await prepare();
    spoil(checkout);
    await assert.rejects(prepare(), /clean main checkout with its canonical/u);
    assert.deepEqual(activeChecks, [checkout]);
  });

// A `git` in front of the real one on PATH: it logs each call, may hang or fail on chosen calls, then runs the real git.
function fakeGit(t: TestContext, script: string) {
  const dir = scratchDirectory(t);
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh\nREAL=${real}\nLOG=${dir}/calls\nif [ "$1" = fetch ]; then\necho x >> "$LOG"\nN=$(wc -l < "$LOG" | tr -d ' ')\n${script}\nfi\nexec "$REAL" "$@"\n`,
    { mode: 0o755 },
  );
  return { PATH: `${dir}:${process.env.PATH}`, calls: join(dir, "calls") };
}

function fetchHarness(t: TestContext, script: string) {
  const { checkout, activeChecks, upstream } = createdCheckout(t);
  const fake = fakeGit(t, script);
  const rejections: string[] = [];
  const waits: number[] = [];
  const env = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${upstream}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/relomy/dk_results.git",
    PATH: fake.PATH,
  };
  const prepare = (options = {}) =>
    prepareSourceCheckout(
      "relomy/dk_results",
      checkout,
      {
        assertActive: (path: string) => {
          activeChecks.push(path);
        },
        env,
        reject: (reason: string) => {
          rejections.push(reason);
          return new Error(`rejected: ${reason}`);
        },
      },
      {
        wait: async (ms: number) => {
          waits.push(ms);
        },
        ...options,
      },
    );
  const fetches = () =>
    readFileSync(fake.calls, "utf8").split("\n").filter(Boolean).length;
  return { checkout, activeChecks, rejections, waits, prepare, fetches };
}

const failWith = (stderr: string) => `echo '${stderr}' >&2; exit 128`;

test("a fetch that fails with a retryable reason and then succeeds prepares the checkout", async (t) => {
  const h = fetchHarness(
    t,
    `if [ "$N" -lt 3 ]; then ${failWith("fatal: unable to access: Could not resolve host: github.com")}; fi`,
  );
  await h.prepare();
  assert.equal(h.fetches(), 3);
  assert.deepEqual(h.waits, [1_000, 3_000]);
  assert.equal(h.activeChecks.length, 3);
  assert.ok(git(h.checkout, "rev-parse", "main"));
});

test("a fetch that outlasts its limit is stopped and retried", async (t) => {
  const h = fetchHarness(t, `if [ "$N" -lt 2 ]; then sleep 30; fi`);
  await h.prepare({ firstFetchTimeoutMs: 300 });
  assert.equal(h.fetches(), 2);
});

test("when every attempt fails the error names the reason and the attempts, not token access", async (t) => {
  const h = fetchHarness(
    t,
    failWith("fatal: unable to access: Could not resolve host: github.com"),
  );
  await assert.rejects(h.prepare(), (error: Error) => {
    assert.match(error.message, /host could not be resolved \(3 attempts\)/u);
    assert.doesNotMatch(error.message, /token/u);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(h.fetches(), 3);
});

test("when every attempt times out the error says so with the attempts", async (t) => {
  const h = fetchHarness(t, "sleep 30");
  await assert.rejects(
    h.prepare({ firstFetchTimeoutMs: 200 }),
    (error: Error) => {
      assert.match(error.message, /timed out after 0\.2s \(3 attempts\)/u);
      assert.doesNotMatch(error.message, /token/u);
      return true;
    },
  );
});

test("a limit of whole minutes is named in minutes and any other in seconds", () => {
  assert.equal(describeLimit(300_000), "5 minutes");
  assert.equal(describeLimit(60_000), "1 minute");
  assert.equal(describeLimit(200), "0.2s");
  assert.equal(describeLimit(90_000), "90s");
});

test("a checkout with origin/main gets the shorter limit and one without gets the longer", async (t) => {
  const h = fetchHarness(t, "sleep 1");
  // No origin/main yet: the longer limit lets the slow first fetch finish.
  await h.prepare({ timeoutMs: 100, firstFetchTimeoutMs: 5_000 });
  assert.equal(h.fetches(), 1);
  // origin/main now exists: the shorter limit stops the same slow fetch.
  await assert.rejects(
    h.prepare({ timeoutMs: 100, firstFetchTimeoutMs: 5_000 }),
    /timed out after 0\.1s/u,
  );
});

test("HTTP 401 is rejected through access on the first attempt", async (t) => {
  const h = fetchHarness(
    t,
    failWith("error: The requested URL returned error: 401"),
  );
  await assert.rejects(h.prepare(), /rejected: HTTP status 401/u);
  assert.deepEqual(h.rejections, ["HTTP status 401"]);
  assert.equal(h.fetches(), 1);
});

for (const status of ["403", "404"])
  test(`HTTP ${status} fails on the first attempt and mentions access`, async (t) => {
    const h = fetchHarness(
      t,
      failWith(`error: The requested URL returned error: ${status}`),
    );
    await assert.rejects(
      h.prepare(),
      new RegExp(
        `HTTP status ${status} \\(1 attempt\\); the writer token may lack access to relomy/dk_results`,
        "u",
      ),
    );
    assert.equal(h.fetches(), 1);
  });

test("a credential in git's output stays out of the error", async (t) => {
  const h = fetchHarness(
    t,
    failWith(
      "fatal: unable to access https://x-access-token:ghs_SECRET@github.com/: The requested URL returned error: 403",
    ),
  );
  await assert.rejects(h.prepare(), (error: Error) => {
    assert.doesNotMatch(error.message, /ghs_SECRET/u);
    assert.equal(error.cause, undefined);
    return true;
  });
});
