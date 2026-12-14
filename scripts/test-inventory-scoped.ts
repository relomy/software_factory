// `--pure-move` without pairs: all scoped files at base against all scoped files
// at head. One pairing decides which base file each head file continues, and the
// body comparison and the import-order checks both use it. The order of
// statements across separate modules is not observable, so each head file takes
// the place where its code starts in the base; the order inside every file is
// still compared.
import type { MoveProof } from "./test-inventory-move-report.ts";
import { compareMove } from "./test-inventory-move.ts";
import { pairHead, type BaseSide } from "./test-inventory-pairing.ts";
import { wholeSide } from "./test-inventory-selection.ts";
import { Tally } from "./test-inventory-tally.ts";
import { advise, prepareHead } from "./test-inventory-type-strip.ts";

export type SourceFile = { path: string; text: string };

export function proveScopedMove(
  base: SourceFile[],
  head: SourceFile[],
  /** Renames Git detected between base and head, as head path -> base path. */
  renames: ReadonlyMap<string, string> = new Map(),
  /** Strip types from `.ts` heads first; what then differs is advisory. */
  stripTypes = false,
  /** Omit the source lines of tolerated findings from the block. */
  summary = false,
): MoveProof {
  // A `.ts` base is stripped like its head, so both sides are stripped code.
  const preparedBase = base.map((file) =>
    prepareHead(file.path, file.text, stripTypes),
  );
  const baseSide = wholeSide(
    base.map((file, index) => ({
      path: file.path,
      text: preparedBase[index]?.text ?? file.text,
    })),
  );
  // `export` is tolerated on either side, so it takes no part in the search.
  const baseBody = baseSide.side.tokens.filter(
    (token) => token.role !== "export",
  );
  const pairBase: BaseSide = {
    body: baseBody,
    keys: baseBody.map((token) => token.key),
    paths: new Set(base.map((file) => file.path)),
    imports: baseSide.side.imports,
  };
  const prepared = head.map((file) =>
    prepareHead(file.path, file.text, stripTypes),
  );
  const errors = [...preparedBase, ...prepared].flatMap(
    (file) => file.error ?? [],
  );
  if (errors.length > 0) {
    const run = new Tally();
    errors.forEach((error) => run.stripError(error));
    return run.summary([], 1);
  }
  const heads = head
    .map((file, index) =>
      wholeSide([{ path: file.path, text: prepared[index]?.text ?? "" }]),
    )
    .map((file, index) => {
      const { origin, at, findings } = pairHead(file, pairBase, renames);
      return { file, index, origin, at, findings };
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
  const compared = advise(
    compareMove(baseSide.side, headSide.side, { scopedOrigins }),
    prepared,
  );
  const result = {
    ...compared,
    findings: [
      ...heads.flatMap(({ findings }) => findings),
      ...compared.findings,
    ],
  };
  const name = (paths: string[]) => paths.join(", ") || "(none)";
  const run = new Tally(summary);
  run.add(
    `pair 1: ${name(base.map((f) => f.path))} -> ${name(headSide.parsed.map((p) => p.file))}`,
    result,
    baseSide.parsed,
    headSide.parsed,
  );
  return run.summary([], 1);
}
