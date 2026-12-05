import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  exitCodeOf,
  readRunOutcome,
  type EndStatus,
} from "./run-outcome-read.ts";

const END_STATUSES = [
  "human-review",
  "needs-human",
  "checks-failed",
  "failed",
  "triage",
  "readiness-complete",
] as const satisfies readonly EndStatus[];

// The End status rows of the README's exit-code table: each exit code with the statuses its row names in backticks.
// Exit 4 is a refused Review request, which has no saved record, so its row is not an End status row.
function endStatusRows() {
  const readme = readFileSync(new URL("README.md", import.meta.url), "utf8");
  const table = readme.split("## Exit codes")[1]!.split("\n## ")[0]!;
  return [...table.matchAll(/^\| (\d+) +\| (.+?) +\|$/gmu)]
    .map(([, code, cell]) => ({
      code: Number(code),
      statuses: [...cell!.matchAll(/`([^`]+)`/gu)].map(([, name]) => name!),
    }))
    .filter(({ code }) => code !== 4);
}

test("the README exit-code table names each End status once, with the exit code the run outcome gives it", () => {
  const rows = endStatusRows();
  assert.deepEqual(
    rows.map(({ code }) => code),
    [0, 1, 2, 3]
  );
  const documented = rows.flatMap(({ code, statuses }) =>
    statuses.map((status) => [status, code] as const)
  );
  assert.deepEqual(
    documented.map(([status]) => status).toSorted(),
    [...END_STATUSES].toSorted()
  );
  for (const [status, code] of documented)
    assert.equal(exitCodeOf(readRunOutcome({ status })), code, status);
});
