import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { hangBounds } from "./hang-bounds.ts";
import { evaluate } from "./mutation.ts";

const mutationEnv = { MUTATION_COVERAGE_DIRECTORY: "/tmp/coverage" };
const never = () => new Promise<never>(() => {});
const pause = (milliseconds: number) =>
  new Promise<string>((done) =>
    setTimeout(() => done("finished"), milliseconds),
  );

test("a multi-second npm start passes the ordinary bound the old 2000 ms bound failed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hang-bounds-"));
  const path = process.env["PATH"];
  t.after(() => {
    process.env["PATH"] = path;
    rmSync(dir, { recursive: true, force: true });
  });
  // A stub `npm` that is slow to start stands in for a loaded host.
  const stub = join(dir, "npm");
  writeFileSync(
    stub,
    `#!${process.execPath}\nsetTimeout(() => console.log("tests 1 · pass 1 · fail 0 · skipped 0 · todo 0"), 2500);\n`,
  );
  chmodSync(stub, 0o755);
  process.env["PATH"] = `${dir}${delimiter}${path}`;
  const silent = { write: () => true };
  const options = { cwd: dir, sink: { stdout: silent, stderr: silent } };
  const pending = evaluate(join(dir, "baseline.json"), options);
  const tight = hangBounds({ env: mutationEnv }).bounded(() => pending);
  // A shorter ordinary bound than the 50 s default (still 4 times the stub's
  // start) keeps a hung `evaluate` mutant inside Stryker's timeout, so it is
  // killed rather than reported as a timeout.
  const ordinary = hangBounds({
    env: {},
    ordinaryMilliseconds: 10_000,
  }).bounded(() => pending);
  const [old, current] = await Promise.allSettled([tight(), ordinary()]);
  assert.equal(old.status, "rejected");
  assert.match(
    String((old as PromiseRejectedResult).reason),
    /hung after 2000ms/,
  );
  assert.deepEqual(current, { status: "fulfilled", value: "passed" });
});

test("a mutation run keeps the tight bounds and its test timeout", () => {
  const { quick, bounded } = hangBounds({ env: mutationEnv });
  assert.deepEqual(quick, { timeout: 8000 });
  return assert.rejects(bounded(never, 50)(), /hung after 50ms/);
});

test("an ordinary run has generous bounds below the 90 s test timeout", () => {
  const { quick, commandDeadline } = hangBounds({ env: {} });
  assert.ok(quick.timeout > 50_000 && quick.timeout < 90_000);
  assert.ok(commandDeadline >= 30_000 && commandDeadline < quick.timeout);
});

test("a hang in a mutation run fails every later call at once", async () => {
  const { bounded } = hangBounds({ env: mutationEnv });
  const first = bounded(never, 50);
  const later = bounded(() => pause(1), 50);
  await assert.rejects(first(), /hung after 50ms/);
  const started = Date.now();
  await assert.rejects(later(), /an earlier call hung/);
  assert.ok(Date.now() - started < 40);
});

test("a slow call in an ordinary run is one failure, not a cascade", async () => {
  const { bounded } = hangBounds({ env: {}, ordinaryMilliseconds: 50 });
  await assert.rejects(bounded(() => pause(300), 5000)(), /hung after 50ms/);
  assert.equal(await bounded(() => pause(1))(), "finished");
  assert.equal(
    await bounded((value: string) => pause(1).then(() => value))("x"),
    "x",
  );
});

test("an ordinary run still fails an assertion when a call hangs", () => {
  const { bounded } = hangBounds({ env: {}, ordinaryMilliseconds: 50 });
  return assert.rejects(bounded(never)(), /hung after 50ms/);
});
