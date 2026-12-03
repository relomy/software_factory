// Plans the `.mjs` to `.ts` conversion batches of #623: lists the remaining
// tracked `.mjs` files in dependency layers, with line counts, and pairs each
// module with its own test file (`<name>.mjs` with `<name>.test.mjs`), since
// docs/TESTING.md ("Converting a leaf `.mjs` to `.ts`") renames them together.
//
// A unit is a module with its own test, a module without one, or a test file
// with no module of that name. Layer 0 units import no `.mjs` outside the unit;
// a layer N unit imports only `.ts` files and units of lower layers. A unit
// that imports an excluded file, or sits in an import cycle, gets no layer and
// is listed with the files it waits on.
//
// Usage: node scripts/mjs-batch-plan.ts [--max-lines <n>]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

// Out of scope of #623: a separate split spec covers these and their tests.
export const OUT_OF_SCOPE = [
  "coordinator/report.mjs",
  "coordinator/report.test.mjs",
  "coordinator/gh.mjs",
  "coordinator/gh.test.mjs",
  "coordinator/activity-repair.mjs",
  "coordinator/activity-repair.test.mjs",
];

// #623 leaves files over 230 lines for a later decision.
export const DEFAULT_MAX_LINES = 230;

export interface PlannedFile {
  path: string;
  lines: number;
}

export interface Unit {
  files: PlannedFile[];
  kind: "pair" | "module" | "test";
  // A module that only test files import (a fake, a fixture builder).
  testOnly: boolean;
  // Tracked `.mjs` and `.ts` files outside the unit that import it.
  importers: number;
}

export interface LayeredUnit extends Unit {
  layer: number;
}

export interface WaitingUnit extends Unit {
  // The `.mjs` files outside the unit that hold it back.
  waitsOn: string[];
}

export interface ExcludedFile extends PlannedFile {
  reason: string;
}

export interface Plan {
  layers: LayeredUnit[][];
  waiting: WaitingUnit[];
  excluded: ExcludedFile[];
}

export interface PlanOptions {
  maxLines?: number;
  outOfScope?: readonly string[];
}

const IMPORT_PATTERN = /\b(?:from|import)\s*\(?\s*["']([^"'\n]+)["']/g;

/** Relative specifiers of the static, re-export and dynamic imports. */
export function parseImports(source: string): string[] {
  return [...source.matchAll(IMPORT_PATTERN)]
    .map((match) => match[1] ?? "")
    .filter((specifier) => /^\.\.?\//.test(specifier));
}

export function countLines(source: string): number {
  if (source === "") return 0;
  const breaks = source.split("\n").length - 1;
  return source.endsWith("\n") ? breaks : breaks + 1;
}

const isTest = (path: string) => /\.test\.(?:mjs|ts)$/.test(path);

function resolveImports(path: string, source: string): string[] {
  return parseImports(source).map((specifier) =>
    normalize(join(dirname(path), specifier))
  );
}

/**
 * Plans the batches from tracked sources, keyed by repository-relative path.
 * Only `.mjs` files are planned; `.ts` files count as importers.
 */
export function planBatches(
  sources: ReadonlyMap<string, string>,
  { maxLines = DEFAULT_MAX_LINES, outOfScope = OUT_OF_SCOPE }: PlanOptions = {}
): Plan {
  const imports = new Map<string, string[]>();
  for (const [path, source] of sources) {
    imports.set(path, resolveImports(path, source));
  }
  const modules = [...sources.keys()].filter((path) => path.endsWith(".mjs"));
  const lines = new Map(
    modules.map((path) => [path, countLines(sources.get(path) ?? "")])
  );
  const excluded: ExcludedFile[] = [];
  const unitOf = new Map<string, string[]>();
  for (const path of modules.toSorted()) {
    const own = path.replace(/\.test\.mjs$/, ".mjs");
    if (isTest(path) && own !== path && sources.has(own)) continue;
    const test = path.replace(/\.mjs$/, ".test.mjs");
    const files = isTest(path) || !sources.has(test) ? [path] : [path, test];
    const reasons = files.flatMap((file) => {
      if (outOfScope.includes(file)) return [`${file}: out of scope of #623`];
      const count = lines.get(file) ?? 0;
      return count > maxLines ? [`${file}: over ${maxLines} lines`] : [];
    });
    if (reasons.length) {
      for (const file of files) {
        excluded.push({
          path: file,
          lines: lines.get(file) ?? 0,
          reason: reasons.join("; "),
        });
      }
      continue;
    }
    for (const file of files) unitOf.set(file, files);
  }
  const units = [...new Set(unitOf.values())];
  const describe = <Extra>(files: string[], extra: Extra): Unit & Extra => {
    const importers = [...imports]
      .filter(
        ([path, targets]) =>
          !files.includes(path) &&
          targets.some((target) => files.includes(target))
      )
      .map(([path]) => path);
    const module = files.find((file) => !isTest(file));
    return {
      files: files.map((path) => ({ path, lines: lines.get(path) ?? 0 })),
      kind: files.length === 2 ? "pair" : module ? "module" : "test",
      testOnly:
        module !== undefined &&
        importers.length > 0 &&
        importers.every((path) => isTest(path)),
      importers: importers.length,
      ...extra,
    };
  };
  const dependencies = new Map(
    units.map((files) => [
      files,
      [
        ...new Set(
          files.flatMap((file) =>
            (imports.get(file) ?? []).filter(
              (target) => target.endsWith(".mjs") && sources.has(target)
            )
          )
        ),
      ].filter((target) => !files.includes(target)),
    ])
  );
  const layerOf = new Map<string, number>();
  const layers: LayeredUnit[][] = [];
  let pending = units;
  for (;;) {
    const ready = pending.filter((files) =>
      (dependencies.get(files) ?? []).every((target) => layerOf.has(target))
    );
    if (!ready.length) break;
    for (const files of ready) {
      for (const file of files) layerOf.set(file, layers.length);
    }
    layers.push(
      ready.map((files) => describe(files, { layer: layers.length }))
    );
    pending = pending.filter((files) => !ready.includes(files));
  }
  const waiting = pending.map((files) =>
    describe(files, {
      waitsOn: (dependencies.get(files) ?? [])
        .filter((target) => !layerOf.has(target))
        .toSorted(),
    })
  );
  return { layers, waiting, excluded };
}

function describeFiles(files: PlannedFile[]): string {
  return files.map(({ path, lines }) => `${path} (${lines})`).join(" + ");
}

function describeUnit(unit: Unit): string {
  const notes = [
    unit.kind === "test" ? "test only" : "",
    unit.testOnly ? "imported by tests only" : "",
    `${unit.importers} importer${unit.importers === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return `  ${describeFiles(unit.files)} [${notes.join(", ")}]`;
}

const totalLines = (units: Unit[]) =>
  units.reduce(
    (sum, unit) =>
      sum + unit.files.reduce((count, file) => count + file.lines, 0),
    0
  );

export function formatPlan({ layers, waiting, excluded }: Plan): string {
  const sections = layers.map((units, layer) => [
    `layer ${layer}: ${units.length} units, ${totalLines(units)} lines`,
    ...units.map((unit) => describeUnit(unit)),
  ]);
  if (waiting.length) {
    sections.push([
      `not layered: ${waiting.length} units, ${totalLines(waiting)} lines`,
      ...waiting.map(
        (unit) => `${describeUnit(unit)} waits on ${unit.waitsOn.join(", ")}`
      ),
    ]);
  }
  if (excluded.length) {
    sections.push([
      `excluded: ${excluded.length} files`,
      ...excluded.map((file) => `  ${describeFiles([file])}: ${file.reason}`),
    ]);
  }
  return `${sections.map((lines) => lines.join("\n")).join("\n\n")}\n`;
}

export function parseMaxLines(argv: readonly string[]): number {
  if (!argv.length) return DEFAULT_MAX_LINES;
  const [flag, value] = argv;
  const maxLines = Number(value);
  if (
    flag !== "--max-lines" ||
    argv.length !== 2 ||
    !Number.isInteger(maxLines)
  ) {
    throw new Error("usage: node scripts/mjs-batch-plan.ts [--max-lines <n>]");
  }
  return maxLines;
}

/** Tracked `.mjs` and `.ts` sources of the repository at `root`. */
export function readTrackedSources(root: string): Map<string, string> {
  const paths = execFileSync("git", ["ls-files", "-z", "--", "*.mjs", "*.ts"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  return new Map(
    paths.map((path) => [path, readFileSync(join(root, path), "utf8")])
  );
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  process.stdout.write(
    formatPlan(
      planBatches(readTrackedSources(root), {
        maxLines: parseMaxLines(process.argv.slice(2)),
      })
    )
  );
}
