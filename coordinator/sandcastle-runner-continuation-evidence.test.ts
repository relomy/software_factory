// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { isRecord } from "../scripts/test-support/json-reader.ts";
import { PROVIDERS } from "./agent-phase-harness.ts";
import { asRecord } from "./sandcastle-runner-fakes.ts";
import {
  continuationHarness,
  IMPLEMENTED,
  lastContinuationEvidenceCount,
} from "./sandcastle-runner-turn-fixtures.ts";

// What a guard failure carries when the source repository changed.
type SourceGitChangesError = Error & { sourceGitChanges?: unknown[] };

test("a source repository change made during the resumed turn fails the phase like one made in the first", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: () => {
      execFileSync("git", [
        "-C",
        harness.runner.sourceRepositoryPath,
        "tag",
        "planted-in-resume",
      ]);
      return { stdout: IMPLEMENTED };
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error: SourceGitChangesError) => error.sourceGitChanges?.length === 1,
    );
  } finally {
    await harness.cleanup();
  }
});

test("a guard rejection after the resumed turn still retains both turns' evidence", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: () => {
      execFileSync("git", [
        "-C",
        harness.runner.sourceRepositoryPath,
        "tag",
        "planted-in-resume",
      ]);
      return { stdout: IMPLEMENTED };
    },
  });
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error: SourceGitChangesError) => error.sourceGitChanges?.length === 1,
    );
    assert.deepEqual(
      harness.evidence
        .filter(isRecord)
        .filter((item) => item.returned)
        .map((item) => asRecord(item.returned).stdout),
      ["no block", IMPLEMENTED],
    );
    assert.equal(lastContinuationEvidenceCount(harness), 2);
  } finally {
    await harness.cleanup();
  }
});

test("a guard rejection when the resumed turn returned nothing writes the unavailable marker for it", async () => {
  const harness = await continuationHarness({
    first: () => ({ stdout: "no block" }),
    resumed: () => assert.fail("replaced below"),
  });
  const run = harness.sandbox.run;
  harness.sandbox.run = async (options) => {
    const first = await run(options);
    return {
      ...asRecord(first),
      resume: async () => {
        execFileSync("git", [
          "-C",
          harness.runner.sourceRepositoryPath,
          "tag",
          "planted-in-resume",
        ]);
        throw new Error("codex exited 1");
      },
    };
  };
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error: SourceGitChangesError) => error.sourceGitChanges?.length === 1,
    );
    const marker = asRecord(harness.evidence.at(-1));
    assert.equal(marker.returned, undefined);
    assert.equal(asRecord(marker.promptEvidence).form, "unavailable");
    assert.equal(lastContinuationEvidenceCount(harness), 2);
  } finally {
    await harness.cleanup();
  }
});

// The failure text depends on the provider: Codex's error reaches the caller as it is, Claude's is a fixed message.
for (const provider of PROVIDERS) {
  test(`${provider}: a resume that throws is reported as a failed resume, caused by the first turn's missing result and naming its raw output`, async () => {
    const harness = await continuationHarness({
      provider,
      first: () => ({ stdout: "interim message" }),
      resumed: () => {
        throw new Error("codex exited with code 1");
      },
    });
    try {
      await assert.rejects(
        harness.runner.run("implementation", harness.context),
        (error: Error) => {
          assert.match(error.message, /resum\w* .*failed/i);
          assert.match(
            error.message,
            provider === "codex"
              ? /codex exited with code 1/
              : /Claude invocation failed/,
          );
          assert.match(
            error.message,
            /first turn raw output: .*implementation-attempt-001-1\.json/,
          );
          assert.ok(error.cause instanceof Error);
          assert.match(
            error.cause.message,
            /^Agent output contained no <factory-result> block/,
          );
          return true;
        },
      );
      const marker = asRecord(harness.evidence.at(-1));
      assert.equal(marker.returned, undefined);
      assert.equal(asRecord(marker.promptEvidence).form, "unavailable");
      assert.equal(lastContinuationEvidenceCount(harness), 2);
    } finally {
      await harness.cleanup();
    }
  });
}

test("an abort during the resumed turn ends the phase as an abort does, with evidence for both turns", async () => {
  const controller = new AbortController();
  const reason = new Error("operator cancelled");
  const harness = await continuationHarness({
    first: () => ({ stdout: "interim message" }),
    resumed: () => {
      controller.abort(reason);
      throw reason;
    },
  });
  harness.context.signal = controller.signal;
  try {
    await assert.rejects(
      harness.runner.run("implementation", harness.context),
      (error: Error) => error === reason,
    );
    assert.deepEqual(
      harness.evidence
        .filter(isRecord)
        .filter((item) => item.returned)
        .map((item) => asRecord(item.returned).stdout),
      ["interim message"],
    );
    assert.equal(
      asRecord(asRecord(harness.evidence.at(-1)).promptEvidence).form,
      "unavailable",
    );
    assert.equal(lastContinuationEvidenceCount(harness), 2);
    const tmpdir = harness.calls[0]?.options?.agent.env?.TMPDIR;
    assert.ok(tmpdir);
    await assert.rejects(stat(tmpdir), {
      code: "ENOENT",
    });
  } finally {
    await harness.cleanup();
  }
});

// Each provider's session files land in its own storage: Codex's sessions directory, Claude's projects directory.
for (const provider of PROVIDERS) {
  test(`${provider}: the captured sessions tree is made owner-only after the phase`, async () => {
    const harness = await continuationHarness({
      provider,
      first: () => ({ stdout: "no block" }),
      resumed: ({ moveHead, committed }) => {
        moveHead();
        return { stdout: IMPLEMENTED, commits: [{ sha: committed }] };
      },
    });
    // Sandcastle copies the session under the task's session storage.
    const sessions =
      provider === "codex"
        ? harness.runner.codexSessionStorage.hostSessionsDir
        : harness.runner.claudeSessionStorage.hostProjectsDir;
    // Codex files its rollouts by date; Claude files a transcript under a directory for its project.
    const levels = provider === "codex" ? ["2026", "11", "11"] : ["project"];
    const nested = join(sessions, ...levels);
    const fileName = provider === "codex" ? "rollout.jsonl" : "session.jsonl";
    const run = harness.sandbox.run;
    harness.sandbox.run = async (options) => {
      await mkdir(nested, { recursive: true, mode: 0o755 });
      await chmod(sessions, 0o755);
      await writeFile(join(nested, fileName), "{}\n", { mode: 0o644 });
      await chmod(nested, 0o755);
      await chmod(join(nested, fileName), 0o644);
      return run(options);
    };
    try {
      await harness.runner.run("implementation", harness.context);
      for (const directory of [
        sessions,
        ...levels.map((_, index) =>
          join(sessions, ...levels.slice(0, index + 1)),
        ),
      ])
        // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
        assert.equal((await stat(directory)).mode & 0o777, 0o700, directory);
      assert.equal((await stat(join(nested, fileName))).mode & 0o777, 0o600);
    } finally {
      await harness.cleanup();
    }
  });
}
