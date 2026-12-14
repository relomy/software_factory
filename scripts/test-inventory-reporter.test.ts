import assert from "node:assert/strict";
import test from "node:test";
import inventoryReporter, {
  type InventoryEvent,
} from "./test-inventory-reporter.ts";

function ev(
  type: "test:pass" | "test:fail",
  name: string,
  nesting: number,
  extra: Record<string, unknown> = {},
): InventoryEvent {
  return {
    type,
    data: {
      name,
      nesting,
      file: "/x/a.test.mjs",
      details: { type: "test" },
      ...extra,
    },
  };
}

function suite(name: string, nesting: number, extra = {}): InventoryEvent {
  return ev("test:pass", name, nesting, {
    details: { type: "suite" },
    ...extra,
  });
}

async function inventory(events: InventoryEvent[]) {
  async function* source() {
    yield* events;
  }
  const lines: string[] = [];
  for await (const line of inventoryReporter(source())) lines.push(line);
  return lines.map((line) => JSON.parse(line)).sort(byNames);
}

function byNames(a: { names: string[] }, b: { names: string[] }): number {
  return a.names.join("\0").localeCompare(b.names.join("\0"));
}

test("prefixes each test with its ancestor suite names, post-order", async () => {
  const lines = await inventory([
    ev("test:pass", "t1", 2),
    suite("inner", 1),
    ev("test:pass", "t2", 1),
    suite("outer", 0),
    ev("test:pass", "top", 0),
  ]);
  assert.deepEqual(lines, [
    { names: ["outer", "inner", "t1"], outcome: "pass" },
    { names: ["outer", "t2"], outcome: "pass" },
    { names: ["top"], outcome: "pass" },
  ]);
});

test("a test with subtests counts as a test and its subtests are prefixed", async () => {
  const lines = await inventory([
    ev("test:pass", "sub", 1),
    ev("test:pass", "parent", 0),
  ]);
  assert.deepEqual(lines, [
    { names: ["parent"], outcome: "pass" },
    { names: ["parent", "sub"], outcome: "pass" },
  ]);
});

test("reports skip, todo and fail outcomes and never lists suites", async () => {
  const lines = await inventory([
    ev("test:pass", "s", 1, { skip: "why" }),
    ev("test:pass", "t", 1, { todo: true }),
    ev("test:fail", "f", 1),
    ev("test:pass", "plain", 1, { skip: false }),
    suite("S", 0, { skip: true }),
  ]);
  assert.deepEqual(lines, [
    { names: ["S", "f"], outcome: "fail" },
    { names: ["S", "plain"], outcome: "pass" },
    { names: ["S", "s"], outcome: "skip" },
    { names: ["S", "t"], outcome: "todo" },
  ]);
});

test("keeps files apart and keeps duplicate names", async () => {
  const lines = await inventory([
    {
      ...ev("test:pass", "dup", 1),
      data: { ...ev("test:pass", "dup", 1).data, file: "/x/a" },
    },
    {
      ...ev("test:pass", "dup", 1),
      data: { ...ev("test:pass", "dup", 1).data, file: "/x/b" },
    },
    { ...suite("S", 0), data: { ...suite("S", 0).data, file: "/x/b" } },
    { ...suite("S", 0), data: { ...suite("S", 0).data, file: "/x/a" } },
  ]);
  assert.deepEqual(lines, [
    { names: ["S", "dup"], outcome: "pass" },
    { names: ["S", "dup"], outcome: "pass" },
  ]);
});

test("flushes tests still pending when the stream ends", async () => {
  const lines = await inventory([ev("test:pass", "orphan", 1)]);
  assert.deepEqual(lines, [{ names: ["orphan"], outcome: "pass" }]);
});

test("ignores other event types", async () => {
  const lines = await inventory([
    { type: "test:start", data: { name: "x", nesting: 0, file: "f" } },
    ev("test:pass", "a", 0),
  ]);
  assert.deepEqual(lines, [{ names: ["a"], outcome: "pass" }]);
});

test("a file with no tests, which node reports as a test named by its path, is left out", async () => {
  const lines = await inventory([
    {
      type: "test:pass",
      data: {
        name: "empty.test.mjs",
        nesting: 0,
        file: "/x/empty.test.mjs",
        details: { type: "test" },
      },
    },
    {
      type: "test:fail",
      data: {
        name: "bad.test.mjs",
        nesting: 0,
        file: "/x/bad.test.mjs",
        details: { type: "test" },
      },
    },
  ]);
  assert.deepEqual(lines, [{ names: ["bad.test.mjs"], outcome: "fail" }]);
});
