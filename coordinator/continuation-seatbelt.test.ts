// Real Sandcastle and Seatbelt with a stand-in `codex` executable: no model, no credentials. It shows that the
// session Sandcastle captures under the factory's own CODEX_HOME can be resumed, which fixture sandboxes cannot.
// Skipped where Seatbelt is unusable: off macOS, inside another sandbox, or without python3 or Command Line Tools Git.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveCommandLineToolsGit } from "./host-git-tool.ts";
import {
  codexAgentMessage,
  codexThreadStarted,
} from "./provider-stream-fixtures.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

function commandLineToolsGitAvailable() {
  try {
    resolveCommandLineToolsGit();
    return true;
  } catch {
    return false;
  }
}

function seatbeltAvailable() {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" },
    );
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function skipReason() {
  if (!seatbeltAvailable()) return "Seatbelt unavailable";
  if (!commandLineToolsGitAvailable())
    return "Command Line Tools Git unavailable (xcrun resolves Git elsewhere, e.g. Xcode)";
  return false;
}

const THREAD = "00000000-0000-4000-8000-000000000001";
// The resumed turn's report, whose summary the shell fills in: the quotes step out of the single-quoted line.
const RESUMED_REPORT = codexAgentMessage(
  JSON.stringify({ report: { result: "implemented", summary: "SUMMARY" } }),
).replace("SUMMARY", `'"$summary in $TMPDIR"'`);

// `codex exec` ends its first turn without a result block, after writing its session under $CODEX_HOME. `codex exec
// resume <id>` must find that session there, then commits and reports.
// Both turns must be able to read the result schema file named by `--output-schema` from inside Seatbelt (#865), and the
// resumed turn reports it as the final JSON object, `{"report": ...}`.
const FAKE_CODEX = `#!/bin/sh
prompt=$(cat)
schema=""
previous=""
for argument in "$@"; do
  [ "$previous" = "--output-schema" ] && schema="$argument"
  previous="$argument"
done
if [ -z "$schema" ] || ! grep -q '"report"' "$schema"; then
  echo "result schema unreadable: $schema" >&2
  exit 1
fi
sessions="$CODEX_HOME/sessions/2026/11/11"
thread=${THREAD}
if [ "$2" = "resume" ]; then
  file="$sessions/rollout-2026-11-11T00-00-00-$thread.jsonl"
  [ -f "$file" ] || { echo "no session at $file" >&2; exit 1; }
  echo '${codexThreadStarted(THREAD)}'
  echo work > resumed.txt
  git add resumed.txt
  git -c user.name=T -c user.email=t@example.com commit -q -m resumed
  summary=$(printf %s "$prompt" | tr -d '"<>')
  echo '${RESUMED_REPORT}'
else
  mkdir -p "$sessions"
  printf '%s\\n' '{"payload":{"role":"user","content":[{"type":"input_text","text":"first turn"}]}}' > "$sessions/rollout-2026-11-11T00-00-00-$thread.jsonl"
  echo '${codexThreadStarted(THREAD)}'
  echo '${codexAgentMessage("Read-only stages done; moving to fixes.")}'
fi
`;

test(
  "a turn without a result is resumed through the session captured under the factory's CODEX_HOME, and the resumed commit counts",
  { skip: skipReason() },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-continuation-test-")),
    );
    const originalPath = process.env.PATH;
    let runner: SandcastlePhaseRunner | undefined;
    try {
      const source = join(root, "app");
      const codexHome = join(root, "codex-home");
      const bin = join(root, "bin");
      await mkdir(source);
      await mkdir(bin);
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "fixture");
      const head = git(source, "rev-parse", "main");
      await mkdir(codexHome, { mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
      await writeFile(join(bin, "codex"), FAKE_CODEX, { mode: 0o755 });
      process.env.PATH = `${bin}:${originalPath}`;

      runner = new SandcastlePhaseRunner({
        task: { id: "continuation", request: "Add a file.", input: { head } },
        repositoryPath: source,
        branch: "factory/continuation",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      const evidence: unknown[] = [];
      const continuations: unknown[] = [];
      const result = await runner.run(
        "implementation",
        phaseContext(head, {
          phaseAttempt: 1,
          captureEvidence: async (item: unknown) => {
            evidence.push(item);
            return {
              path: `evidence/${evidence.length}.json`,
              absolutePath: join(root, `evidence-${evidence.length}.json`),
            };
          },
          recordContinuation: async (continuation: unknown) => {
            continuations.push(structuredClone(continuation));
          },
        }),
      );
      assert.ok(isRecord(result));

      assert.equal(result.result, "implemented");
      assert.notEqual(result.head, head);
      assert.equal(
        git(source, "rev-parse", "factory/continuation"),
        result.head,
      );
      // The resumed turn got the follow-up prompt and the same agent TMPDIR as the first.
      assert.ok(typeof result.summary === "string");
      assert.match(
        result.summary,
        /You ended without a result\. Finish the task and give exactly one result as your final output, in its `report` member\. in .*\/runtime\/tmp\/agent-/,
      );
      const lastContinuation = continuations.at(-1);
      assert.ok(isRecord(lastContinuation));
      assert.ok(Array.isArray(lastContinuation.evidence));
      assert.equal(lastContinuation.evidence.length, 2);
      assert.ok(typeof lastContinuation.reason === "string");
      assert.match(
        lastContinuation.reason,
        /contained no <factory-result> block/,
      );
      // The session was copied to the host, where Sandcastle's resume check looks for it.
      const session = await readFile(
        join(
          codexHome,
          "sessions/2026/11/11/rollout-2026-11-11T00-00-00-00000000-0000-4000-8000-000000000001.jsonl",
        ),
        "utf8",
      );
      assert.match(session, /first turn/);
    } finally {
      process.env.PATH = originalPath;
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
