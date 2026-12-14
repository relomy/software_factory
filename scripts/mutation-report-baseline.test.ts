import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hangBounds } from "./hang-bounds.ts";
import { baselineKind, evaluate as rawEvaluate } from "./mutation.ts";
import { directory } from "./test-support/mutation-repository.ts";

// A mutant that hangs the code under test must fail an assertion here; see
// hang-bounds.ts for the tight mutation-run bounds and the ordinary-run ones.
const { bounded, quick } = hangBounds();
const evaluate = bounded(rawEvaluate);

test("baseline classification requires a real passing summary", () => {
  const dot = (tests: number, pass: number, fail: number, cancelled = "") =>
    `tests ${tests} · pass ${pass} · fail ${fail} · skipped 0 · todo 0${cancelled}\n`;
  const tap = (tests: number, pass: number, fail: number, stopped: number) =>
    `# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled ${stopped}\n`;
  assert.equal(baselineKind(dot(3, 3, 0), 0, null), "passed");
  assert.equal(baselineKind(tap(3, 3, 0, 0), 0, null), "passed");
  assert.equal(baselineKind(dot(3, 3, 0, " · cancelled 0"), 0, null), "passed");
  assert.equal(baselineKind(dot(3, 2, 1), 1, null), "test-failure");
  assert.equal(baselineKind(tap(3, 2, 1, 0), 1, null), "test-failure");
  for (const [text, code, signal] of [
    [dot(3, 3, 0), 0, "SIGTERM"],
    [dot(3, 3, 0), 1, null],
    [dot(3, 2, 1), 0, null],
    [dot(3, 2, 1), 2, null],
    [dot(0, 0, 0), 0, null],
    [dot(3, 0, 0), 0, null],
    [dot(3, 3, 0, " · cancelled 1"), 0, null],
    [tap(3, 3, 0, 1), 0, null],
    [dot(3, 3, 0), null, null],
    ["not a summary\n", 0, null],
    ["", 1, null],
  ] as const)
    assert.equal(baselineKind(text, code, signal), "infrastructure", text);
});

test("baseline summaries are matched exactly, line by line", () => {
  const dot = (
    tests: number | string,
    pass: number | string,
    fail: number | string,
  ) =>
    `tests ${tests} \u00b7 pass ${pass} \u00b7 fail ${fail} \u00b7 skipped 12 \u00b7 todo 34\n`;
  assert.equal(baselineKind(dot(1225, 1225, 0), 0, null), "passed");
  assert.equal(baselineKind(dot(100, 99, 10), 1, null), "test-failure");
  assert.equal(
    baselineKind(`noise\n${dot(12, 12, 0)}tail\n`, 0, null),
    "passed",
  );
  assert.equal(baselineKind(`x${dot(12, 12, 0)}`, 0, null), "infrastructure");
  assert.equal(
    baselineKind(dot(12, 12, 0).trimEnd() + " extra\n", 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace(" \u00b7 skipped 12", ""), 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("todo 34", "todo x"), 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("skipped 12", "skipped"), 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("tests", "test"), 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("pass", "ok"), 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(dot(12, 12, 0).replace("fail", "bad"), 0, null),
    "infrastructure",
  );
  assert.equal(baselineKind(dot("x", 12, 0), 0, null), "infrastructure");
  assert.equal(baselineKind(dot(12, "x", 0), 0, null), "infrastructure");
  assert.equal(baselineKind(dot(12, 12, "x"), 0, null), "infrastructure");
  const cancelled = dot(12, 12, 0).trimEnd() + " \u00b7 cancelled 10\n";
  assert.equal(baselineKind(cancelled, 0, null), "infrastructure");
  assert.equal(baselineKind(cancelled.replace("10", "0"), 0, null), "passed");
  assert.equal(
    baselineKind(cancelled.replace("10", "x"), 0, null),
    "infrastructure",
  );
  const tap = (tests: number, pass: number, fail: number, stopped: number) =>
    `# tests ${tests}\r\n# suites 20\n# pass ${pass}\r\n# fail ${fail}\n# cancelled ${stopped}\n`;
  assert.equal(baselineKind(tap(120, 120, 0, 0), 0, null), "passed");
  assert.equal(baselineKind(tap(120, 110, 10, 0), 1, null), "test-failure");
  assert.equal(baselineKind(tap(120, 120, 0, 10), 0, null), "infrastructure");
  assert.equal(
    baselineKind("x" + tap(12, 12, 0, 0), 0, null),
    "infrastructure",
  );
  assert.equal(
    baselineKind(
      tap(12, 12, 0, 0).replace("# suites 20", "# suites x"),
      0,
      null,
    ),
    "infrastructure",
  );
  assert.equal(
    baselineKind(tap(12, 12, 0, 0).replace("# suites 20", "# suites"), 0, null),
    "infrastructure",
  );
  for (const word of ["tests", "suites", "pass", "fail", "cancelled"])
    assert.equal(
      baselineKind(
        tap(12, 12, 0, 0).replace(`# ${word}`, `# no${word}`),
        0,
        null,
      ),
      "infrastructure",
      word,
    );
  for (const value of ["12", "20"])
    assert.equal(
      baselineKind(tap(12, 12, 0, 0).replace(`${value}`, "x"), 0, null),
      "infrastructure",
      value,
    );
});

test(
  "evaluate classifies the repository's own test summary and echoes its output",
  quick,
  async (t) => {
    const dir = directory(t);
    const output = join(dir, "baseline.json");
    const sink = { out: "", err: "" };
    const stream = (name: "out" | "err") => ({
      write: (chunk: string) => (sink[name] += chunk),
    });
    const run = (script: string) => {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ scripts: { "test:unit": script } }),
      );
      return evaluate(output, {
        cwd: dir,
        sink: { stdout: stream("out"), stderr: stream("err") },
      });
    };
    const kind = await run(
      "node -e \"console.log('tests 4 · pass 4 · fail 0 · skipped 0 · todo 0'); console.error('E')\"",
    );
    assert.equal(kind, "passed");
    assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), {
      kind: "passed",
    });
    assert.equal(readFileSync(output, "utf8").endsWith("\n"), true);
    assert.ok(sink.out.includes("tests 4"));
    assert.ok(sink.err.includes("E"));
    assert.equal(
      await run(
        "node -e \"console.log('tests 4 · pass 3 · fail 1 · skipped 0 · todo 0'); process.exit(1)\"",
      ),
      "test-failure",
    );
    assert.equal(
      await run("node -e \"console.log('nothing')\""),
      "infrastructure",
    );
    assert.equal(await run("definitely-not-a-program-xyz"), "infrastructure");
    const unreachable = await evaluate(output, {
      cwd: join(dir, "missing"),
      sink: { stdout: stream("out"), stderr: stream("err") },
    });
    assert.equal(unreachable, "infrastructure");
  },
);
