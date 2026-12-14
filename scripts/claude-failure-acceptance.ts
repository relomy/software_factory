// Opt-in native probes. Unit tests inject fixture runners; the CLI never does.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
// Sandcastle is installed by the coordinator package, not the root scripts package.
import { createWorktree } from "../coordinator/node_modules/@ai-hero/sandcastle/dist/index.js";
import {
  CLEANUP_MS,
  DEADLINE_MS,
  SCENARIOS,
  SUPPORTED,
  createSource,
  withNormalizedToken,
} from "./claude-failure-acceptance/native-probes.ts";
import { runFailureScenario } from "./claude-failure-acceptance/scenario.ts";

export type {
  SandboxRunOptions,
  StreamEvent,
} from "./claude-failure-acceptance/native-probes.ts";
export type {
  RunnerOptions,
  SignalledContext,
} from "./claude-failure-acceptance/scenario-types.ts";
export {
  errorKind,
  observeWorktrees,
  verifyFailure,
} from "./claude-failure-acceptance/native-probes.ts";
export {
  CLEANUP_MS,
  DEADLINE_MS,
  SCENARIOS,
  createSource,
  runFailureScenario,
  withNormalizedToken,
};

async function main() {
  const [scenario, model, token, normalize] = process.argv.slice(2);
  assert.ok(
    scenario !== undefined && SCENARIOS.includes(scenario),
    `Usage: node scripts/claude-failure-acceptance.ts <${SCENARIOS.join("|")}> <model> /absolute/private/token-file`,
  );
  if (!SUPPORTED.includes(scenario)) {
    console.log(
      JSON.stringify({
        scenario,
        accepted: false,
        outcome: "unsupported",
        detail:
          "No production fault injection adapter; classification is not acceptance",
      }),
    );
    process.exitCode = 2;
    return;
  }
  assert.ok(
    model &&
      token !== undefined &&
      token.startsWith("/") &&
      (process.argv.length === 5 ||
        (process.argv.length === 6 && normalize === "--normalize-token")),
    "Explicit model and absolute private token file required",
  );
  assert.equal(process.platform, "darwin", "macOS Seatbelt required");
  process.umask(0o077);
  const parent = join(homedir(), ".factory-provider-acceptance");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  assert.ok(
    info.isDirectory() &&
      !info.isSymbolicLink() &&
      !(info.mode & 0o077) &&
      info.uid === process.getuid?.(),
  );
  const root = await mkdtemp(join(parent, "failure-"));
  await writeFile(
    join(root, "harness.json"),
    JSON.stringify({
      scenario,
      model,
      accepted: false,
      outcome: "in-progress",
      deadlineMs: DEADLINE_MS,
      cleanupBoundMs: CLEANUP_MS,
    }),
    { mode: 0o600 },
  );
  // Hard stop if native execution ignores abort or cleanup hangs. Never remove
  // the lease or evidence on this path; process exit cannot prove child exit.
  const watchdog = setTimeout(
    () => {
      const failure = {
        scenario,
        accepted: false,
        outcome: "hard-bound-exceeded",
        privateEvidence: root,
        cleanup: "unconfirmed; inspect retained lease and native processes",
      };
      writeFileSync(join(root, "harness.json"), JSON.stringify(failure), {
        mode: 0o600,
      });
      process.stdout.write(`${JSON.stringify(failure)}\n`);
      process.exit(2);
    },
    DEADLINE_MS + CLEANUP_MS + 5_000,
  );
  try {
    const source = await createSource(root);
    const run = (privateToken: string) =>
      runFailureScenario({
        scenario,
        root,
        ...source,
        model,
        token: resolve(privateToken),
        nativeCreateWorktree: createWorktree,
      });
    const result = normalize
      ? await withNormalizedToken(token, run)
      : await run(token);
    console.log(JSON.stringify({ ...result, privateEvidence: root }, null, 2));
    process.exitCode = result.accepted ? 0 : 2;
  } catch (error) {
    await writeFile(
      join(root, "harness-error.txt"),
      error instanceof Error ? (error.stack ?? String(error)) : String(error),
      { mode: 0o600 },
    );
    console.log(
      JSON.stringify({
        scenario,
        accepted: false,
        outcome: "harness-failure",
        privateEvidence: root,
      }),
    );
    process.exitCode = 2;
  } finally {
    clearTimeout(watchdog);
  }
  // All supported cleanup has been awaited. Do not let pending native callbacks
  // extend the command's bound; residual descendants remain explicitly unproven.
  process.exit(process.exitCode ?? 2);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
