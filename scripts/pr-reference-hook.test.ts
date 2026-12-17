import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decide, runHook, type HookDependencies } from "./pr-reference-hook.ts";

// The hook of #602, with the file read and the GitHub lookups injected.

const cwd = "/work/repo";
const script = fileURLToPath(
  new URL("./pr-reference-hook.ts", import.meta.url),
);

interface Fakes {
  dependencies: HookDependencies;
  lookups: number[];
  fetched: Array<string | undefined>;
}

function fakes(
  options: {
    files?: Record<string, string>;
    pullRequestBody?: string;
    pullRequests?: number[];
    fail?: boolean;
  } = {},
): Fakes {
  const lookups: number[] = [];
  const fetched: Array<string | undefined> = [];
  return {
    lookups,
    fetched,
    dependencies: {
      readFile: (path) => {
        const body = options.files?.[path];
        if (body === undefined) throw new Error(`ENOENT: ${path}`);
        return body;
      },
      fetchPullRequestBody: async (command) => {
        fetched.push(command.target);
        if (options.fail) throw new Error("gh: not logged in");
        return options.pullRequestBody ?? "";
      },
      isPullRequest: async (number) => {
        lookups.push(number);
        if (options.fail) throw new Error("GitHub returned 502");
        return options.pullRequests?.includes(number) ?? false;
      },
    },
  };
}

test("blocks create and edit on an unmarked issue and names it", async () => {
  const commands = [
    'gh pr create --title t --body "Fixes #1\n\nSee #212 and #212"',
    "gh pr edit 7 -b 'Related: #212'",
  ];
  const decisions = await Promise.all(
    commands.map((command) => decide(command, cwd, fakes().dependencies)),
  );
  assert.deepEqual(
    decisions.map(({ blocked, warnings }) => [blocked.length, warnings]),
    [
      [1, []],
      [1, []],
    ],
  );
  assert.match(
    decisions[0]?.blocked[0] ?? "",
    /^Blocked gh pr create: #212 must use a closing keyword/,
  );
  assert.match(decisions[1]?.blocked[0] ?? "", /^Blocked gh pr edit: #212/);
});

test("names every unmarked issue", async () => {
  const decision = await decide(
    "gh pr create --body 'a #4 b #5 Refs #6'",
    cwd,
    fakes().dependencies,
  );
  assert.deepEqual(
    decision.blocked.map((message) => /#\d+/.exec(message)?.[0]),
    ["#4", "#5"],
  );
});

test("allows a clean body, a body with no reference, and an unmarked pull request", async () => {
  const { dependencies, lookups } = fakes({ pullRequests: [9] });
  const decisions = await Promise.all(
    [
      "gh pr create --body 'Fixes #1 and Refs #2, `#3`'",
      "gh pr create --body 'No references'",
      "gh pr edit 7 --body 'Follows #9'",
    ].map((command) => decide(command, cwd, dependencies)),
  );
  assert.deepEqual(decisions, Array(3).fill({ blocked: [], warnings: [] }));
  assert.deepEqual(lookups, [9]);
});

test("checks a body file and warns when it cannot read one", async () => {
  const { dependencies } = fakes({ files: { "/work/repo/b.md": "see #8" } });
  const blocked = await decide("gh pr create -F b.md", cwd, dependencies);
  assert.match(blocked.blocked.join(), /#8 must use/);
  const missing = await decide("gh pr create -F gone.md", cwd, dependencies);
  assert.deepEqual(missing.blocked, []);
  assert.match(missing.warnings.join(), /could not read the body.*ENOENT/);
});

test("checks the body of a here-document", async () => {
  const command = "gh pr create --body-file - <<'EOF'\nsee #8\nEOF\n";
  const decision = await decide(command, cwd, fakes().dependencies);
  assert.match(decision.blocked.join(), /#8 must use/);
});

test("allows a body it cannot read, with a warning", async () => {
  const decision = await decide(
    'gh pr create --body "$(cat draft.md)"',
    cwd,
    fakes().dependencies,
  );
  assert.deepEqual(decision.blocked, []);
  assert.match(decision.warnings.join(), /could not check gh pr create/);
});

test("allows a command with no body flag without any lookup", async () => {
  const { dependencies, lookups, fetched } = fakes();
  const decision = await decide(
    "gh pr create --fill && gh pr edit 3 --title 'Fixes #1'",
    cwd,
    dependencies,
  );
  assert.deepEqual(decision, { blocked: [], warnings: [] });
  assert.deepEqual([lookups, fetched], [[], []]);
});

test("re-checks the current body on merge and blocks on an unmarked issue", async () => {
  const { dependencies, fetched } = fakes({
    pullRequestBody: "Fixes #1\n\nalso #212",
  });
  const decision = await decide("gh pr merge 12 --squash", cwd, dependencies);
  assert.deepEqual(fetched, ["12"]);
  assert.equal(decision.blocked.length, 1);
  assert.match(
    decision.blocked[0] ?? "",
    /^Blocked gh pr merge: #212 must use.*Edit the pull request body, then merge again\.$/,
  );
  const clean = await decide(
    "gh pr merge",
    cwd,
    fakes({ pullRequestBody: "Fixes #1" }).dependencies,
  );
  assert.deepEqual(clean, { blocked: [], warnings: [] });
});

test("allows with a warning when the lookup or the body fetch fails", async () => {
  const { dependencies } = fakes({ fail: true });
  const merge = await decide("gh pr merge 12", cwd, dependencies);
  assert.deepEqual(merge.blocked, []);
  assert.match(
    merge.warnings.join(),
    /could not read the pull request body.*not logged in/,
  );
  const create = await decide(
    "gh pr create --body 'see #212'",
    cwd,
    dependencies,
  );
  assert.deepEqual(create.blocked, []);
  assert.match(create.warnings.join(), /could not look up.*502/);
});

test("checks each command in a chain", async () => {
  const decision = await decide(
    "gh pr create --body 'x #1' && gh pr edit 2 --body 'y #2'",
    cwd,
    fakes().dependencies,
  );
  assert.equal(decision.blocked.length, 2);
});

test("exits 2 to block and 0 to allow, writing to stderr", async () => {
  const errors: string[] = [];
  const run = (input: unknown) =>
    runHook(
      typeof input === "string" ? input : JSON.stringify(input),
      fakes().dependencies,
      (message) => errors.push(message),
    );
  const bash = (command: string) => ({
    tool_name: "Bash",
    tool_input: { command },
    cwd,
  });
  assert.equal(await run(bash("gh pr create --body 'see #212'")), 2);
  assert.match(errors.join(), /#212 must use a closing keyword/);
  errors.length = 0;
  assert.equal(await run(bash("gh pr create --body 'Fixes #212'")), 0);
  assert.equal(await run(bash("ls")), 0);
  assert.equal(await run(bash('gh pr create --body "$B"')), 0);
  assert.match(errors.join(), /allowing, CI checks the body on each push/);
  assert.equal(
    await run({
      tool_name: "Edit",
      tool_input: { command: "gh pr create --body 'see #1'" },
    }),
    0,
  );
  assert.equal(await run({ tool_name: "Bash", tool_input: {} }), 0);
  assert.equal(await run("not json"), 0);
  assert.match(errors.join(), /ignoring unreadable hook input/);
});

function runProcess(input: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [script],
      { env: { PATH: process.env.PATH } },
      (error, _stdout, stderr) =>
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          stderr,
        }),
    );
    child.stdin?.end(input);
  });
}

test("running the script as a process reads the hook JSON from stdin", async () => {
  const hook = (command: string) =>
    JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd });
  assert.deepEqual(await runProcess(hook("ls")), { code: 0, stderr: "" });
  assert.deepEqual(
    await runProcess(hook("gh pr create --body 'No references.'")),
    { code: 0, stderr: "" },
  );
  assert.equal((await runProcess("{")).code, 0);
});
