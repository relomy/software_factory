// An ordered diff of two sequences (Myers, O(ND)): the shortest edit script of
// deletions and insertions that turns the first into the second.

export type Op = {
  kind: "equal" | "delete" | "insert";
  base: number;
  head: number;
};

/** More edits than this and the files are too different to line up. */
export const MAX_EDITS = 2000;

export function editScript(
  base: string[],
  head: string[],
  maxEdits = MAX_EDITS,
): Op[] | undefined {
  let start = 0;
  while (
    start < base.length &&
    start < head.length &&
    base[start] === head[start]
  ) {
    start += 1;
  }
  let end = 0;
  while (
    end < base.length - start &&
    end < head.length - start &&
    base[base.length - 1 - end] === head[head.length - 1 - end]
  ) {
    end += 1;
  }
  const middle = shortest(
    base.slice(start, base.length - end),
    head.slice(start, head.length - end),
    maxEdits,
  );
  if (!middle) return undefined;
  const ops: Op[] = [];
  for (let i = 0; i < start; i += 1)
    ops.push({ kind: "equal", base: i, head: i });
  for (const op of middle) {
    ops.push({ ...op, base: op.base + start, head: op.head + start });
  }
  for (let i = end; i > 0; i -= 1) {
    ops.push({
      kind: "equal",
      base: base.length - i,
      head: head.length - i,
    });
  }
  return ops;
}

function shortest(
  a: string[],
  b: string[],
  maxEdits: number,
): Op[] | undefined {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return trivial(n, m);
  const limit = Math.min(n + m, maxEdits);
  const offset = limit + 1;
  const frontier = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d += 1) {
    trace.push(frontier.slice());
    for (let k = -d; k <= d; k += 2) {
      const down =
        k === -d ||
        (k !== d &&
          (frontier[offset + k - 1] ?? 0) < (frontier[offset + k + 1] ?? 0));
      let x = down
        ? (frontier[offset + k + 1] ?? 0)
        : (frontier[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      frontier[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m, offset);
    }
  }
  return undefined;
}

function trivial(n: number, m: number): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < n; i += 1) ops.push({ kind: "delete", base: i, head: 0 });
  for (let j = 0; j < m; j += 1) ops.push({ kind: "insert", base: 0, head: j });
  return ops;
}

function backtrack(
  trace: Int32Array[],
  edits: number,
  n: number,
  m: number,
  offset: number,
): Op[] {
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = edits; d > 0; d -= 1) {
    const before = trace[d] as Int32Array;
    const k = x - y;
    const down =
      k === -d ||
      (k !== d &&
        (before[offset + k - 1] ?? 0) < (before[offset + k + 1] ?? 0));
    const previousK = down ? k + 1 : k - 1;
    const previousX = before[offset + previousK] ?? 0;
    const previousY = previousX - previousK;
    while (
      x > (down ? previousX : previousX + 1) &&
      y > (down ? previousY + 1 : previousY)
    ) {
      x -= 1;
      y -= 1;
      ops.push({ kind: "equal", base: x, head: y });
    }
    if (down) {
      y -= 1;
      ops.push({ kind: "insert", base: x, head: y });
    } else {
      x -= 1;
      ops.push({ kind: "delete", base: x, head: y });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    ops.push({ kind: "equal", base: x, head: y });
  }
  return ops.reverse();
}
