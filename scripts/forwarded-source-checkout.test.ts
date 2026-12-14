import assert from "node:assert/strict";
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
  fetchFailureMessage,
  prepareSourceCheckout,
  standardCheckoutPath,
} from "./forwarded-request.ts";
import { fixtureRepo } from "./test-inventory-fixture.ts";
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

test("a failed fetch says the writer token may lack access to the repository", () => {
  const message = fetchFailureMessage("relomy/dk_results");
  assert.match(message, /writer token may lack access to relomy\/dk_results/u);
  assert.doesNotMatch(message, /ghp_|github_pat_|Authorization|token file/u);
});

test("preparing the source checkout throws the access message when the fetch fails", async () => {
  const repository = "relomy/dk_results";
  const fixture = fixtureRepo({});
  try {
    fixture.run("git", [
      "remote",
      "add",
      "origin",
      `https://github.com/${repository}.git`,
    ]);
    // Redirect the GitHub URL to a path that does not exist: no network access.
    const env = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url./nonexistent/forwarded-source/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    };
    await assert.rejects(
      prepareSourceCheckout(repository, fixture.root, {
        assertActive: () => undefined,
        env,
        reject: () =>
          assert.fail("a missing path is not a credential rejection"),
      }),
      (error: Error) => error.message === fetchFailureMessage(repository),
    );
  } finally {
    fixture.dispose();
  }
});
