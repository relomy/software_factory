// Node test-runner custom reporter: yields one JSON line per test, carrying the
// full name (ancestor suite names, then the test name) and its outcome. Suites
// are not listed. The names come from the run's event stream, not from source.
// https://nodejs.org/api/test.html#custom-reporters

export type Outcome = "pass" | "fail" | "skip" | "todo";

export type InventoryEvent = {
  type: string;
  data: {
    name?: string;
    nesting?: number;
    file?: string;
    skip?: unknown;
    todo?: unknown;
    details?: { type?: string };
  };
};

type Pending = { nesting: number; names: string[]; outcome: Outcome };

export default async function* testInventoryReporter(
  source: AsyncIterable<InventoryEvent>,
): AsyncGenerator<string> {
  // Node reports a test after its subtests, so a suite event claims the
  // pending tests deeper than it. Tracked per file: files run in parallel.
  const pendingByFile = new Map<string, Pending[]>();
  for await (const { type, data } of source) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const file = data.file ?? "";
    const pending = pendingByFile.get(file) ?? [];
    pendingByFile.set(file, pending);
    const nesting = data.nesting ?? 0;
    const name = data.name ?? "";
    for (const claimed of pending) {
      if (claimed.nesting > nesting) {
        claimed.names.unshift(name);
        claimed.nesting = nesting;
      }
    }
    if (data.details?.type !== "suite" && !isEmptyFile(type, data)) {
      pending.push({ nesting, names: [name], outcome: outcomeOf(type, data) });
    }
    if (nesting === 0) {
      for (const done of pending.splice(0)) yield line(done);
    }
  }
  for (const pending of pendingByFile.values()) {
    for (const done of pending) yield line(done);
  }
}

// Node reports a file with no tests as a passing test named by its path. That
// name depends on the file, so it is left out; a failing file still counts.
function isEmptyFile(type: string, data: InventoryEvent["data"]): boolean {
  const { name = "", file = "", nesting = 0 } = data;
  return (
    type === "test:pass" && nesting === 0 && name !== "" && file.endsWith(name)
  );
}

function outcomeOf(type: string, data: InventoryEvent["data"]): Outcome {
  if (type === "test:fail") return "fail";
  if (isSet(data.skip)) return "skip";
  if (isSet(data.todo)) return "todo";
  return "pass";
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== false;
}

function line({ names, outcome }: Pending): string {
  return `${JSON.stringify({ names, outcome })}\n`;
}
