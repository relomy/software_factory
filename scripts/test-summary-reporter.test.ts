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

const skipEvents: ReporterEvent[] = [
  {
    type: "test:pass",
    data: {
      nesting: 1,
      name: "needs a browser",
      file: `${process.cwd()}/coordinator/a.test.ts`,
      skip: "no browser",
    },
  },
  {
    type: "test:pass",
    data: {
      nesting: 1,
      name: "bare skip",
      file: `${process.cwd()}/b.test.ts`,
      skip: true,
    },
  },
  { type: "test:pass", data: { nesting: 1, name: "ran", skip: false } },
  {
    type: "test:summary",
    data: {
      file: undefined,
      counts: counts({ tests: 3, passed: 1, skipped: 2 }),
    },
  },
];

test("lists each skipped test with its reason when FACTORY_LIST_SKIPS is set", async () => {
  process.env.FACTORY_LIST_SKIPS = "1";
  try {
    assert.equal(
      await collect(skipEvents),
      "skipped: coordinator/a.test.ts — needs a browser: no browser\n" +
        "skipped: b.test.ts — bare skip: no reason given\n" +
        "tests 3 · pass 1 · fail 0 · skipped 2 · todo 0\n",
    );
  } finally {
    delete process.env.FACTORY_LIST_SKIPS;
  }
});

test("lists no skipped test without FACTORY_LIST_SKIPS", async () => {
  assert.equal(
    await collect(skipEvents),
    "tests 3 · pass 1 · fail 0 · skipped 2 · todo 0\n",
  );
});

test("lists no skipped test when FACTORY_LIST_SKIPS is not 1", async () => {
  process.env.FACTORY_LIST_SKIPS = "0";
  try {
    assert.equal(
      await collect(skipEvents),
      "tests 3 · pass 1 · fail 0 · skipped 2 · todo 0\n",
    );
  } finally {
    delete process.env.FACTORY_LIST_SKIPS;
  }
});

test("lists the executed test count per file when FACTORY_LIST_SKIPS is 1", async () => {
  process.env.FACTORY_LIST_SKIPS = "1";
  const file = `${process.cwd()}/coordinator/a.test.ts`;
  try {
    assert.equal(
      await collect([
        { type: "test:pass", data: { nesting: 0, name: file, file } },
        { type: "test:pass", data: { nesting: 0, name: "one", file } },
        { type: "test:pass", data: { nesting: 1, name: "two", file } },
        {
          type: "test:pass",
          data: { nesting: 0, name: "skipped", file, skip: "why" },
        },
        {
          type: "test:summary",
          data: { file: undefined, counts: counts({ tests: 4, passed: 3 }) },
        },
      ]),
      "skipped: coordinator/a.test.ts — skipped: why\n" +
        "ran: coordinator/a.test.ts: 2\n" +
        "tests 4 · pass 3 · fail 0 · skipped 0 · todo 0\n",
    );
  } finally {
    delete process.env.FACTORY_LIST_SKIPS;
  }
});
