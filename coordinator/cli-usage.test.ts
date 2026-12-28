// The usage text an operator sees must agree with what each command enforces; nothing here touches state or GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { ABANDON_USAGE } from "./abandon.ts";
import { PRUNE_USAGE } from "./prune.ts";
import { main } from "./cli.ts";

const commandUsage = (usage: string) =>
  usage.replace("Usage: node coordinator/cli.ts ", "");

test("retired run options are unknown", async () => {
  for (const option of ["--readiness-only", "--retry-setup"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(main(["run", option]), /Unknown option/);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(main(["run", option, "value"]), /Unknown option/);
  }
});

test("run option errors preserve recognition and missing-value ordering", async () => {
  for (const option of ["--unknown", "constructor", "__proto__"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(main(["run", option]), {
      message: `Unknown option: ${option}`,
    });
  }
  for (const [option, message] of [
    ["--task", "--task requires a value"],
    ["--issue", "--issue requires a value"],
    ["--review-pr", "--review-pr requires a pull request number"],
    ["--intervention", "--intervention requires a short operator note"],
  ] satisfies [string, string][]) {
    for (const tail of [[], ["--unknown"]]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
      await assert.rejects(main(["run", option, ...tail]), { message });
    }
  }
});

test("saved-state routing usage failures happen before reading state or writer files", async () => {
  for (const args of [
    ["--route-saved-state"],
    ["--issue", "1", "--route-saved-state"],
    [
      "--issue",
      "1",
      "--repo",
      "/missing",
      "--route-saved-state",
      "--no-writers",
    ],
    [
      "--issue",
      "1",
      "--repo",
      "/missing",
      "--route-saved-state",
      "--recover-publication",
    ],
    [
      "--issue",
      "1",
      "--repo",
      "/missing",
      "--route-saved-state",
      "--resume-checks",
    ],
  ]) {
    // Invalid option combinations must fail before writer access or saved-state reads.
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep usage checks serial and isolated.
    await assert.rejects(
      main([
        "run",
        ...args,
        "--unattended",
        ...["--writer-app-key-file", "/missing/key.pem"],
        ...["--writer-app-client-id", "Iv23fixtureclient"],
        ...["--writer-app-slug", "factory-fixture"],
      ]),
      /--route-saved-state requires/u,
    );
  }
});

test("retired readiness commands return the ordinary usage", async () => {
  for (const args of [
    ["readiness"],
    ["readiness", "publish"],
    ["readiness", "continue"],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Run fixture operations and subtests serially so shared state and cleanup cannot race.
    await assert.rejects(main(args), (error: Error) => {
      assert.match(error.message, /^Usage:/);
      assert.doesNotMatch(error.message, /\breadiness\b/);
      assert.match(error.message, /\brun --task\b/);
      return true;
    });
  }
});

test("abandon usage says --expected-run-id is required when status shows a run identity", () => {
  assert.match(
    ABANDON_USAGE,
    /--expected-run-id <[^>]*required when status shows one[^>]*>/,
  );
});

test("the top-level usage carries each command's full usage, including --expected-run-id and --state-dir", async () => {
  const error = await main(["unknown-command"]).then(
    () => undefined,
    (thrown: { message?: unknown }) => thrown,
  );
  const message = String(error?.message);
  assert.ok(message.includes(commandUsage(ABANDON_USAGE)), message);
  assert.ok(message.includes(commandUsage(PRUNE_USAGE)), message);
});
