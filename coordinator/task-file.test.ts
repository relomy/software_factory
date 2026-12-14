// A task file is checked where it is read: the same refusals `validateTask` has always made, and a typed task for what
// it accepts, with the file's other fields kept as they were.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadTask } from "./engine.ts";
import { parseTaskFile } from "./task-file.ts";

const head = "a".repeat(40);

test("parseTaskFile returns the task typed and keeps the file's other fields", () => {
  const parsed = parseTaskFile(
    {
      id: "task-1",
      title: "Title",
      request: "Do it",
      input: { head, comments: ["c"], sourceIssue: { issue: 3 } },
      outcomes: { implementation: { result: "implemented" } },
    },
    { headOptional: false },
  );
  assert.equal(parsed.id, "task-1");
  assert.equal(parsed.title, "Title");
  assert.equal(parsed.request, "Do it");
  assert.equal(parsed.input.head, head);
  assert.deepEqual(parsed.input.comments, ["c"]);
  assert.deepEqual(parsed.input.sourceIssue, { issue: 3 });
  assert.deepEqual(parsed.outcomes, {
    implementation: { result: "implemented" },
  });
});

test("parseTaskFile keeps the refusals of validateTask, in the same order", () => {
  assert.throws(
    () => parseTaskFile(null, { headOptional: false }),
    /^Error: Task must be a JSON object$/,
  );
  assert.throws(
    () => parseTaskFile({ id: "Bad", input: {} }, { headOptional: false }),
    /^Error: Task id must contain 1–64 lowercase letters, digits, or hyphens$/,
  );
  assert.throws(
    () => parseTaskFile({ id: "ok" }, { headOptional: false }),
    /^Error: Task input identity is required$/,
  );
  assert.throws(
    () => parseTaskFile({ id: "ok", input: {} }, { headOptional: false }),
    /^Error: input head must be a full 40- or 64-character lowercase Git object id$/,
  );
});

test("parseTaskFile accepts a task without a head only when the head is optional", () => {
  const parsed = parseTaskFile({ id: "ok", input: {} }, { headOptional: true });
  assert.equal(parsed.input.head, undefined);
  assert.equal("head" in parsed.input, false);
});

test("parseTaskFile reads a null title or request as absent, and refuses any other non-string", () => {
  const parsed = parseTaskFile(
    { id: "ok", title: null, request: null, input: { head } },
    { headOptional: false },
  );
  assert.equal(parsed.title, undefined);
  assert.equal(parsed.request, undefined);
  assert.throws(
    () =>
      parseTaskFile(
        { id: "ok", title: 5, input: { head } },
        { headOptional: false },
      ),
    /title must be a string/,
  );
  assert.throws(
    () =>
      parseTaskFile(
        { id: "ok", request: {}, input: { head } },
        { headOptional: false },
      ),
    /request must be a string/,
  );
});

test("parseTaskFile refuses a head that is present but not a string, even when the head is optional", () => {
  assert.throws(
    () =>
      parseTaskFile({ id: "ok", input: { head: 5 } }, { headOptional: true }),
    /input\.head must be a string/,
  );
});

test("loadTask reads and checks a task file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "task-file-"));
  try {
    const path = join(dir, "task.json");
    await writeFile(path, JSON.stringify({ id: "ok", input: { head } }));
    assert.equal((await loadTask(path)).input.head, head);
    await writeFile(path, JSON.stringify({ id: "ok", input: {} }));
    await assert.rejects(loadTask(path), /input head must be/);
    assert.equal(
      (await loadTask(path, { headOptional: true })).input.head,
      undefined,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
