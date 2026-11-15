// The usage text an operator sees must agree with what each command enforces; nothing here touches state or GitHub.
import assert from "node:assert/strict";
import test from "node:test";
import { ABANDON_USAGE } from "./abandon.mjs";
import { REPAIR_USAGE } from "./activity-repair.mjs";
import { main } from "./cli.mjs";

const commandUsage = (usage) =>
  usage.replace("Usage: node coordinator/cli.mjs ", "");

test("abandon usage says --expected-run-id is required when status shows a run identity", () => {
  assert.match(
    ABANDON_USAGE,
    /--expected-run-id <[^>]*required when status shows one[^>]*>/
  );
});

test("the top-level usage carries each command's full usage, including --expected-run-id and --state-dir", async () => {
  const error = await main(["unknown-command"]).then(
    () => undefined,
    (thrown) => thrown
  );
  const message = String(error?.message);
  assert.ok(message.includes(commandUsage(ABANDON_USAGE)), message);
  assert.ok(message.includes(commandUsage(REPAIR_USAGE)), message);
});
