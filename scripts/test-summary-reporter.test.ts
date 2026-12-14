import { test } from "node:test";
import assert from "node:assert/strict";
import testSummaryReporter, {
  type ReporterEvent,
  type SummaryCounts,
} from "./test-summary-reporter.ts";

async function* events(list: ReporterEvent[]) {
  for (const event of list) {
    yield event;
  }
}

async function collect(list: ReporterEvent[]) {
  const lines: string[] = [];
  for await (const chunk of testSummaryReporter(events(list))) {
    lines.push(chunk);
  }
  return lines.join("");
}

const counts = (overrides: Partial<SummaryCounts>): SummaryCounts => ({
  tests: 0,
  passed: 0,
  failed: 0,
  skipped: 0,
  todo: 0,
  cancelled: 0,
  ...overrides,
});

test("prints one totals line from the run-wide summary", async () => {
  const output = await collect([
    { type: "test:pass", data: { nesting: 0, name: "a" } },
    {
      type: "test:summary",
      data: {
        file: "/repo/coordinator/a.test.mjs",
        counts: counts({ tests: 1, passed: 1 }),
      },
    },
    {
      type: "test:summary",
      data: {
        file: undefined,
        counts: counts({ tests: 867, passed: 867 }),
      },
    },
  ]);

  assert.equal(output, "tests 867 · pass 867 · fail 0 · skipped 0 · todo 0\n");
});

test("reports failed, skipped and todo counts", async () => {
  const output = await collect([
    {
      type: "test:summary",
      data: {
        file: undefined,
        counts: counts({ tests: 5, passed: 2, failed: 1, skipped: 1, todo: 1 }),
      },
    },
  ]);

  assert.equal(output, "tests 5 · pass 2 · fail 1 · skipped 1 · todo 1\n");
});

test("reports cancelled tests only when there are some", async () => {
  const output = await collect([
    {
      type: "test:summary",
      data: {
        file: undefined,
        counts: counts({ tests: 3, passed: 2, cancelled: 1 }),
      },
    },
  ]);

  assert.equal(
    output,
    "tests 3 · pass 2 · fail 0 · skipped 0 · todo 0 · cancelled 1\n",
  );
});

test("prints nothing when the run emits no run-wide summary", async () => {
  const output = await collect([{ type: "test:pass", data: { nesting: 0 } }]);

  assert.equal(output, "");
});
