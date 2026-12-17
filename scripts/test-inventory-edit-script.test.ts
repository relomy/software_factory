import assert from "node:assert/strict";
import test from "node:test";
import { editScript } from "./test-inventory-edit-script.ts";

function lcs(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j] ?? 0;
      row[j] = x === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1] ?? 0);
      diagonal = above;
    }
  }
  return row[b.length] ?? 0;
}

test("the edit script rebuilds the head and is as short as the longest common subsequence allows", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let round = 0; round < 300; round += 1) {
    const make = () =>
      Array.from({ length: next() % 14 }, () => "abc"[next() % 3] as string);
    const base = make();
    const head = make();
    const ops = editScript(base, head)!;
    const rebuilt: string[] = [];
    for (const op of ops) {
      if (op.kind !== "delete") rebuilt.push(head[op.head] as string);
      if (op.kind === "equal") assert.equal(base[op.base], head[op.head]);
    }
    assert.deepEqual(rebuilt, head);
    const kept = ops.filter((op) => op.kind === "equal").length;
    assert.equal(kept, lcs(base, head), `${base} -> ${head}`);
    const deleted = ops
      .filter((op) => op.kind === "delete")
      .map((op) => op.base);
    assert.deepEqual(
      [
        ...deleted,
        ...ops.filter((op) => op.kind === "equal").map((op) => op.base),
      ].sort((x, y) => x - y),
      base.map((_, i) => i),
    );
  }
});

test("sequences that differ by more than the limit are not lined up", () => {
  const base = Array.from({ length: 50 }, (_, i) => `a${i}`);
  const head = Array.from({ length: 50 }, (_, i) => `b${i}`);
  assert.equal(editScript(base, head, 10), undefined);
  assert.notEqual(editScript(base, head, 200), undefined);
});
