import assert from "node:assert/strict";
import test from "node:test";
import { parseGhPrCommands, type BodySource } from "./gh-pr-command.ts";

// The hook of #602 reads the commands an agent writes; no shell is run.

const cwd = "/work/repo";

function bodiesOf(command: string): BodySource[] {
  return parseGhPrCommands(command, cwd).flatMap((parsed) => parsed.bodies);
}

const text = (value: string): BodySource => ({ kind: "text", text: value });

test("reads --body in each spelling for create and edit", () => {
  for (const command of [
    'gh pr create --title t --body "Fixes #1"',
    "gh pr create --body 'Fixes #1'",
    "gh pr create --body=Fixes\\ \\#1",
    'gh pr create --body="Fixes #1"',
    'gh pr create -b "Fixes #1"',
    'gh pr create -b"Fixes #1"',
    "gh pr edit 7 --body 'Fixes #1'",
    "gh pr edit 7 -b 'Fixes #1'",
  ]) {
    assert.deepEqual(bodiesOf(command), [text("Fixes #1")], command);
  }
});

test("reads --body-file against the working directory", () => {
  for (const command of [
    "gh pr create --body-file body.md",
    "gh pr create --body-file=body.md",
    "gh pr create -F body.md",
    "gh pr edit 7 -Fbody.md",
  ]) {
    assert.deepEqual(
      bodiesOf(command),
      [{ kind: "file", path: "/work/repo/body.md" }],
      command,
    );
  }
  assert.deepEqual(bodiesOf("gh pr create -F /tmp/b.md"), [
    { kind: "file", path: "/tmp/b.md" },
  ]);
});

test("reads a here-document, as a command substitution or as stdin", () => {
  const substitution = [
    'gh pr create --title "t" --body "$(cat <<\'EOF\'',
    "## Summary",
    "Fixes #1 (costs $5, `code`)",
    "EOF",
    ')"',
  ].join("\n");
  assert.deepEqual(bodiesOf(substitution), [
    text("## Summary\nFixes #1 (costs $5, `code`)"),
  ]);
  const stdin = "gh pr create --body-file - <<'EOF'\nFixes #1\nEOF\n";
  assert.deepEqual(bodiesOf(stdin), [text("Fixes #1")]);
  const next = "gh pr edit 7 -F - <<EOF\nRefs #2\nEOF\necho done";
  assert.deepEqual(bodiesOf(next), [text("Refs #2")]);
});

test("reports a body it cannot read as unknown", () => {
  for (const command of [
    'gh pr create --body "$(cat draft.md)"',
    'gh pr create --body "$BODY"',
    "gh pr create --body $BODY",
    "gh pr create --body `cat draft.md`",
    "gh pr create --body $(cat draft.md)",
    "cat draft.md | gh pr create --body-file -",
    'gh pr create --body-file "$DRAFT"',
  ]) {
    const [body] = bodiesOf(command);
    assert.equal(body?.kind, "unknown", command);
  }
});

test("finds the command in a chain, with a prefix, a repo flag or a directory change", () => {
  const found = parseGhPrCommands(
    "git push && cd sub; GH_TOKEN=x gh -R o/r pr create -b 'Fixes #1' | tee log",
    cwd,
  );
  assert.deepEqual(found, [
    {
      action: "create",
      repo: "o/r",
      target: undefined,
      bodies: [text("Fixes #1")],
      directory: "/work/repo/sub",
    },
  ]);
  assert.equal(
    parseGhPrCommands("echo hi\ngh pr edit 3 -b x # gh pr edit 4 -b y", cwd)
      .length,
    1,
  );
  assert.equal(
    parseGhPrCommands("(gh pr create -b x) || gh pr create -b y", cwd).length,
    2,
  );
});

test("reads the target and repository of merge and edit", () => {
  const targets = (command: string) =>
    parseGhPrCommands(command, cwd).map(({ target, repo }) => ({
      target,
      repo,
    }));
  assert.deepEqual(targets("gh pr merge 12 --squash"), [
    { target: "12", repo: undefined },
  ]);
  assert.deepEqual(targets("gh pr merge --squash --delete-branch"), [
    { target: undefined, repo: undefined },
  ]);
  assert.deepEqual(
    targets("gh pr merge https://github.com/o/r/pull/12 --auto"),
    [{ target: "https://github.com/o/r/pull/12", repo: "o/r" }],
  );
  assert.deepEqual(targets("gh pr merge feature/x -R a/b -t subject -b body"), [
    { target: "feature/x", repo: "a/b" },
  ]);
  assert.deepEqual(targets("gh pr edit 5 --repo=a/b --add-label bug"), [
    { target: "5", repo: "a/b" },
  ]);
});

test("a merge has no body of its own, and disabling auto-merge is not a merge", () => {
  assert.deepEqual(bodiesOf("gh pr merge 3 --body 'subject #9'"), []);
  assert.deepEqual(parseGhPrCommands("gh pr merge 3 --disable-auto", cwd), []);
});

test("a command with no body flag has no body to check", () => {
  for (const command of [
    "gh pr create --fill",
    "gh pr create --fill-first --draft",
    "gh pr edit 3 --title 'Fixes #1'",
    "gh pr create --title 'Fixes #1' --label bug",
  ]) {
    assert.deepEqual(bodiesOf(command), [], command);
    assert.equal(parseGhPrCommands(command, cwd).length, 1, command);
  }
});

test("ignores commands that are not gh pr create, edit or merge", () => {
  for (const command of [
    "",
    "ls -la",
    "gh pr view 3 --json body",
    "gh pr checks 3",
    "gh issue create --body 'Fixes #1'",
    "gh pr",
    "gh pr list --search 'gh pr create'",
    "echo 'gh pr create --body x'",
    "git commit -m 'gh pr create -b x'",
    "gh --version",
  ]) {
    assert.deepEqual(parseGhPrCommands(command, cwd), [], command);
  }
});

test("finds the command after a quoted command substitution", () => {
  assert.deepEqual(bodiesOf('echo "$(date)"; gh pr create --body "Fixes #1"'), [
    text("Fixes #1"),
  ]);
});
