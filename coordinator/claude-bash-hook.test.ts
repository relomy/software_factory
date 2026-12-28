// The Claude Bash hook, run as Claude Code runs it: a node process fed the tool call as JSON on stdin.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const HOOK = join(import.meta.dirname, "sandcastle-runner/claude-bash-hook.ts");

function runHook(command: string, script = HOOK) {
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
  });
  return { blocked: result.status === 2, stderr: result.stderr };
}

const BLOCKED = [
  "echo hi > /tmp/x",
  "echo hi >> /private/tmp/x",
  "echo hi 2>/tmp/err",
  "echo hi &>/tmp/x",
  "cp file.ts /tmp/file.ts.bak",
  "cp -p file.ts /tmp/file.ts.bak",
  "cp -t /tmp file.ts",
  "mv a /private/tmp/b",
  "echo x | tee /tmp/out",
  "touch /tmp/marker",
  "mkdir -p /tmp/work",
  "mktemp /tmp/f.XXXXXX",
  "mktemp -p /tmp",
  "cp a.ts /tmp/a.ts && sed -i s/a/b/ a.ts",
  "cp a.ts /tmp/a.ts; sed -i s/a/b/ a.ts",
  "git status\ncp a /tmp/a",
  "FOO=1 cp a /tmp/a",
  "echo hi >&/tmp/x",
  "echo hi >& /private/tmp/x",
  "cp a \\\n/tmp/b",
  "cp a /tm\\\np/b",
  "cp --target-directory /tmp a",
  "mv --target-directory /private/tmp a",
  "cp -t/tmp a",
  "cp -rt /tmp a",
  "mktemp -p/tmp",
  "mktemp --tmpdir /tmp",
  "sudo cp a /tmp/b",
  "command cp a /tmp/b",
  "env X=1 cp a /tmp/b",
  "time cp a /tmp/b",
  "sudo -n tee /tmp/x",
  "touch -r ref /tmp/new",
  "(cp a /tmp/b)",
  "cd x && (cp a /tmp/b; echo done)",
  "{ cp a /tmp/b; }",
  "{ echo a; } > /tmp/out",
  "if true; then cp a /tmp/b; fi",
  "if cp a /tmp/b; then echo ok; fi",
  "for f in a; do cp $f /tmp/; done",
  'while read f; do cp "$f" /tmp/x; done',
  "! cp a /tmp/b",
  "echo $(cp a /tmp/b)",
  "echo a >(tee /tmp/x)",
  "# note\ncp a /tmp/b",
  "echo a #x\ncp a /tmp/b",
  // A wrapper's option value is not the command.
  "sudo -u root tee /tmp/x",
  "sudo -u root -- cp a /tmp/b",
  "env -u FOO cp a /tmp/b",
  "nice -n 5 cp a /tmp/b",
  // A path that only reaches /tmp after `//`, `.` or `..`.
  "echo hi > //tmp/y",
  "cp a /var/../tmp/b",
  "cp a /private//tmp/b",
  "cp a /Users/x/../../tmp/b",
  // A relative write after a `cd` into /tmp.
  "cd /tmp && touch x",
  "cd /tmp; echo x > y",
  "cd /private/tmp && cp a b",
  "pushd /tmp && mkdir d",
  "cd /tmp\ncp a b",
  "(cd /tmp; touch x)",
  "cd /tmp && cd sub && touch x",
  // A backtick substitution runs its command.
  "echo `cp a /tmp/x`",
];
const ALLOWED = [
  'rg "/tmp" docs',
  'git commit -m "mention /tmp and cp a /tmp/b > /tmp/c"',
  "cat > $TMPDIR/x <<'EOF'\nuse /tmp/x > /tmp/y\ncp a /tmp/b\nEOF\ncat $TMPDIR/x",
  'm="$(cat <<\'EOF\'\nit\'s done)\nEOF\n)"; git commit -m "$m"',
  "cp /tmp/a ./a",
  "cp -p /tmp/a ./a",
  "cp a /Users/x/runtime/tmp/agent-1/a.bak",
  "echo hi > /Users/x/runtime/tmp/agent-1/out",
  "echo hi > $TMPDIR/out 2>&1",
  "echo hi >&2",
  "cp --target-directory dst a",
  "cp -t dst a",
  "(cd x && ls /tmp)",
  "{ echo a; } > $TMPDIR/out",
  "if true; then cp /tmp/a .; fi",
  "echo $(date) /tmp",
  "echo ${HOME}/tmp {a,b}/tmp",
  "cp -t dst /tmp/src",
  "cp --target-directory=dst /tmp/src",
  "mv -t dst /private/tmp/src",
  "touch -r /tmp/ref new",
  "touch --reference /tmp/ref new",
  "touch -r/tmp/ref new",
  "command -v cp",
  "sudo ls /tmp",
  "cp a \\\n$TMPDIR/b",
  "ls /tmp",
  // A `"` inside the heredoc of a `$(…)` in double quotes does not end the quote.
  'git commit -m "$(cat <<\'EOF\'\nThe hook blocks "echo x > /tmp/f" writes\nEOF\n)"',
  'gh pr create --body "$(cat <<\'EOF\'\nsay "hi"; cp a /tmp/b and it\'s done)\nEOF\n)" --title t',
  'git commit -m "$(echo "x > /tmp/y")"',
  // A comment is not a command.
  "cp a b # note: /tmp > /tmp/x",
  "# cp a /tmp/x\nls",
  "echo ${#HOME} > $TMPDIR/x",
  // An input redirect or a here-string only reads.
  "tee out.txt < /tmp/in",
  "tee out.txt </tmp/in",
  "tee out.txt 3< /tmp/in",
  "tee out.txt <<< /tmp/x",
  "touch x <&/tmp/y",
  "cat <",
  "echo hi >",
  "cp a /tmp/../Users/x/b",
  "cd sub && touch x",
  "cd /Users/x && touch y",
  "cd /tmp && ls",
  "cd /tmp && cp a ../Users/b",
  "(cd /tmp && ls); touch x",
  "cd /tmp; cd /Users/x; touch y",
  "cd /tmp; cd; touch y",
  "echo `date` > $TMPDIR/x",
  "echo 'unterminated",
  "echo a > ''",
  "",
];

for (const command of BLOCKED)
  test(`blocks ${JSON.stringify(command)} and says to use $TMPDIR`, () => {
    const result = runHook(command);
    assert.equal(result.blocked, true);
    assert.match(result.stderr, /\$TMPDIR/u);
  });

for (const command of ALLOWED)
  test(`allows ${JSON.stringify(command)}`, () => {
    assert.equal(runHook(command).blocked, false);
  });

test("allows a call whose input is not the expected JSON", () => {
  const result = spawnSync(process.execPath, [HOOK], {
    input: "not json",
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
});

test("blocks when the script is reached through a symlinked directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "claude-bash-hook-"));
  try {
    symlinkSync(dirname(HOOK), join(directory, "link"));
    const result = runHook(
      "cp a /tmp/b",
      join(directory, "link", "claude-bash-hook.ts"),
    );
    assert.equal(result.blocked, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
