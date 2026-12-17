// Observation at the process boundary: a failed run's exit status, the CLI's handling of a malformed opt-in, host
// configuration that is disabled or malformed, sandbox environments without Langfuse settings, an unfinished flush
// that does not keep a child alive, and the v4 HTTP envelope of a host opt-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLangfuseObserver } from "./observation.mjs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.ts";
import { spawnSync } from "node:child_process";
import { nativeSandboxOptions } from "./native-sandbox-options.ts";
import { facts, isSavedRun } from "./observation-fixture.ts";

/** One delivery the Langfuse transport was asked for: endpoint, headers, envelope and abort signal. */
type TransportCall = [string, Record<string, string>, unknown, AbortSignal];

test("a failed run preserves its exit status while shutdown delivery stalls with no other live handles", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-exit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { runTask } from './coordinator/engine.ts';
    async function main() { try {
      await runTask(
        { id: 'failed-exit', input: { head: '1'.repeat(40) } },
        { async run() { throw new Error('deadline exhausted'); }, async close() {} },
        ${JSON.stringify(directory)},
        { observer: { flush: () => new Promise(() => {}) } }
      );
    } catch {
      console.log('result-settled');
      process.exitCode = 1;
    } }
    main();
  `,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 1);
  assert.match(child.stdout, /result-settled/);
  const saved: unknown = JSON.parse(
    await readFile(join(directory, "failed-exit.json"), "utf8"),
  );
  assert.ok(isSavedRun(saved));
  assert.equal(saved.status, "failed");
});

test("CLI malformed opt-in preserves the disabled exit code and saved outcome", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "factory-observer-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const taskPath = join(directory, "task.json");
  await writeFile(
    taskPath,
    JSON.stringify({
      id: "cli-observation",
      input: { head: "1".repeat(40) },
      outcomes: {
        implementation: {
          result: "question",
          questions: ["synthetic question"],
        },
      },
    }),
  );
  let disabledDiagnostic: string | undefined;
  for (const enabled of ["0", "1"]) {
    const stateDirectory = join(directory, enabled);
    const child = spawnSync(
      process.execPath,
      [
        "coordinator/cli.ts",
        "run",
        "--task",
        taskPath,
        "--state-dir",
        stateDirectory,
      ],
      {
        cwd: new URL("..", import.meta.url),
        env: {
          ...gitChildEnv(),
          LANGFUSE_ENABLED: enabled,
          LANGFUSE_BASE_URL: "PRIVATE",
          LANGFUSE_SECRET_KEY: "PRIVATE",
        },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(child.error, undefined);
    assert.equal(child.status, 3, child.stderr);
    const saved: unknown = JSON.parse(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await readFile(join(stateDirectory, "cli-observation.json"), "utf8"),
    );
    assert.ok(isSavedRun(saved));
    assert.equal(saved.status, "needs-human");
    assert.ok(!JSON.stringify(saved).includes("PRIVATE"));
    assert.ok(!child.stdout.includes("PRIVATE"));
    if (enabled === "0") disabledDiagnostic = child.stderr;
    else
      assert.equal(
        child.stderr,
        "Observations disabled: configuration\n" + disabledDiagnostic,
      );
  }
});

test("model and checks sandbox environments never inherit host Langfuse configuration", () => {
  const previous = process.env.LANGFUSE_SECRET_KEY;
  process.env.LANGFUSE_SECRET_KEY = "PRIVATE";
  try {
    for (const hostTemp of [false, true]) {
      const options = nativeSandboxOptions({
        codexHome: "/auth",
        cacheDirectory: "/cache",
        runtimeDirectory: "/runtime",
        hostTemp,
        xcrunCachePath: undefined,
        originalSourcePath: undefined,
        originalSourceCommonDirectory: undefined,
      });
      assert.ok(!JSON.stringify(options).includes("PRIVATE"));
      assert.ok(
        !Object.keys(options.env).some((key) => key.startsWith("LANGFUSE_")),
      );
    }
  } finally {
    if (previous === undefined) delete process.env.LANGFUSE_SECRET_KEY;
    else process.env.LANGFUSE_SECRET_KEY = previous;
  }
});

test("disabled and malformed host configurations are no-ops with at most one fixed diagnostic", async () => {
  for (const env of [
    {},
    { LANGFUSE_ENABLED: "0" },
    { LANGFUSE_ENABLED: "1" },
    {
      LANGFUSE_ENABLED: "1",
      LANGFUSE_BASE_URL: "http://PRIVATE",
      LANGFUSE_PUBLIC_KEY: "PRIVATE",
      LANGFUSE_SECRET_KEY: "PRIVATE",
    },
  ]) {
    const diagnostics: string[] = [];
    const observer = createLangfuseObserver({
      env,
      diagnostic: (value) => diagnostics.push(value),
      transport() {
        assert.fail("disabled transport");
      },
    });
    observer.run(facts);
    observer.attempt(facts);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await observer.flush();
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await observer.flush();
    assert.deepEqual(
      diagnostics,
      env.LANGFUSE_ENABLED === "1"
        ? ["Observations disabled: configuration"]
        : [],
    );
  }
});

test("an unfinished best effort flush does not keep a child process alive", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {createObserver} from './coordinator/observation.mjs'; const observer = createObserver({send: () => new Promise(() => {})}); observer.run(${JSON.stringify(facts)}); observer.flush();`,
    ],
    {
      cwd: new URL("..", import.meta.url),
      env: gitChildEnv(),
      timeout: 2500,
      encoding: "utf8",
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
});

test("host opt-in uses the v4 HTTP envelope and credentials stay out of repository environments", async () => {
  const env = {
    LANGFUSE_ENABLED: "1",
    LANGFUSE_BASE_URL: "https://cloud.langfuse.com",
    LANGFUSE_PUBLIC_KEY: "pk-synthetic",
    LANGFUSE_SECRET_KEY: "sk-synthetic",
    PATH: "/bin",
  };
  const calls: TransportCall[] = [];
  const observer = createLangfuseObserver({
    env,
    transport: async (...args: TransportCall) => calls.push(args),
  });
  observer.run({
    runId: "11111111-1111-4111-8111-111111111111",
    invocationId: "22222222-2222-4222-8222-222222222222",
    start: "2026-01-01",
    end: "2026-01-02",
    outcome: "failed",
  });
  await observer.flush();
  assert.equal(calls.length, 1);
  assert.ok(calls[0]);
  assert.equal(
    calls[0][0],
    "https://cloud.langfuse.com/api/public/otel/v1/traces",
  );
  assert.equal(calls[0][1]["x-langfuse-ingestion-version"], "4");
  assert.equal(
    calls[0][1].authorization,
    "Basic " + Buffer.from("pk-synthetic:sk-synthetic").toString("base64"),
  );
  assert.ok(!JSON.stringify(calls[0][2]).includes("synthetic"));
  assert.deepEqual(gitChildEnv(env), { PATH: "/bin" });
  const diagnostics: string[] = [];
  const disabled = createLangfuseObserver({
    env: { ...env, LANGFUSE_BASE_URL: "https://PRIVATE@bad/path" },
    diagnostic: (value) => diagnostics.push(value),
    transport: () => assert.fail("must not send"),
  });
  disabled.run({});
  await disabled.flush();
  assert.deepEqual(diagnostics, ["Observations disabled: configuration"]);
});
