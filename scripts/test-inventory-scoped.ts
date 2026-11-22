// `--pure-move` without pairs: all scoped files at base against all scoped files
// at head. One pairing decides which base file each head file continues, and the
// body comparison and the import-order checks both use it. The order of
// statements across separate modules is not observable, so each head file takes
// the place where its code starts in the base; the order inside every file is
// still compared.
import type { MoveProof } from "./test-inventory-move-report.ts";
import type { Token } from "./test-inventory-lexer.ts";
import { compareMove } from "./test-inventory-move.ts";
import { headSourceText, Tally, wholeSide } from "./test-inventory-pairs.ts";

export type SourceFile = { path: string; text: string };

type HeadFile = ReturnType<typeof wholeSide>;

export function proveScopedMove(
  base: SourceFile[],
  head: SourceFile[],
  /** Renames Git detected between base and head, as head path -> base path. */
  renames: ReadonlyMap<string, string> = new Map()
): MoveProof {
  const baseSide = wholeSide(base);
  // `export` is tolerated on either side, so it takes no part in the search.
  const baseBody = baseSide.side.tokens.filter(
    (token) => token.role !== "export"
  );
  const baseKeys = baseBody.map((token) => token.key);
  const basePaths = new Set(base.map((file) => file.path));
  const heads = head
    .map((file) =>
      wholeSide([{ ...file, text: headSourceText(file.path, file.text) }])
    )
    .map((file, index) => {
      const pairing = pairHead(file, baseBody, baseKeys, basePaths, renames);
      return { file, index, origin: pairing.origin, at: pairing.at };
    })
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const headSide = {
    side: {
      tokens: heads.flatMap(({ file }) => file.side.tokens),
      imports: heads.flatMap(({ file }) => file.side.imports),
    },
    parsed: heads.flatMap(({ file }) => file.parsed),
  };
  const scopedOrigins = new Map<string, string>();
  for (const { file, origin } of heads) {
    const path = file.parsed[0]?.file;
    if (path !== undefined && origin !== undefined) {
      scopedOrigins.set(path, origin);
    }
  }
  const result = compareMove(baseSide.side, headSide.side, { scopedOrigins });
  const name = (paths: string[]) => paths.join(", ") || "(none)";
  const run = new Tally();
  run.add(
    `pair 1: ${name(base.map((f) => f.path))} -> ${name(headSide.parsed.map((p) => p.file))}`,
    result,
    baseSide.parsed,
    headSide.parsed
  );
  return run.summary([], 1);
}

// The base file a head file continues, and where its code starts in the base.
// Code decides when the file has any: a module keeps its own imports wherever
// its path moved. A file of imports alone has no code to follow, so Git's
// detected rename decides, then the same path.
function pairHead(
  head: HeadFile,
  base: Token[],
  baseKeys: string[],
  basePaths: Set<string>,
  renames: ReadonlyMap<string, string>
): { origin?: string; at: number } {
  const path = head.parsed[0]?.file;
  const needle = head.side.tokens
    .filter((token) => token.role !== "export")
    .slice(0, 12)
    .map((token) => token.key);
  const starts: number[] = [];
  for (
    let at = 0;
    needle.length > 0 && at + needle.length <= baseKeys.length;
    at += 1
  ) {
    if (needle.every((key, i) => baseKeys[at + i] === key)) starts.push(at);
  }
  const files = starts.map((at) => base[at]?.file);
  const at = starts.find((_, i) => files[i] === path) ?? starts[0];
  if (at !== undefined) return { origin: base[at]?.file, at };
  const renamed = path === undefined ? undefined : renames.get(path);
  const origin =
    renamed !== undefined && basePaths.has(renamed)
      ? renamed
      : path !== undefined && basePaths.has(path)
        ? path
        : undefined;
  return { origin, at: baseKeys.length };
}
