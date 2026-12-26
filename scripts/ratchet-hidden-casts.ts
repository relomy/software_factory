// Ratchet source two: the type assertions and non-null assertions that a disable
// comment hides from the main oxlint run. Each TypeScript file with a disable
// comment is linted twice, as written and with its directives neutralised; what
// only the second run reports was hidden. Rules: ratchet-count-rules.ts.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";
import { assertionConfig, neutraliseDisables } from "./ratchet-count-rules.ts";
import { parseOxlintJson } from "./ratchet-oxlint.ts";
import type { Source, Violation } from "./ratchet.ts";

const oxlint = join(
  import.meta.dirname,
  "..",
  "node_modules",
  ".bin",
  "oxlint",
);
const typeScript = /\.[cm]?tsx?$/;
const note = "A disable comment does not apply to this rule.";

// The paths oxlint skips for this repository; the scratch run has its own config.
function ignorePatterns(root: string): string[] {
  const config: unknown = JSON.parse(
    readFileSync(join(root, ".oxlintrc.json"), "utf8").replace(
      /^\s*\/\/.*$/gm,
      "",
    ),
  );
  if (typeof config !== "object" || config === null) return [];
  if (!("ignorePatterns" in config)) return [];
  const { ignorePatterns: patterns } = config;
  return Array.isArray(patterns)
    ? patterns.filter((pattern) => typeof pattern === "string")
    : [];
}

// Lints both copies of every file in one oxlint run.
function lintCopies(contents: ReadonlyMap<string, string>): Violation[] {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-hidden-casts-"));
  try {
    for (const [file, content] of contents) {
      for (const [copy, text] of [
        ["written", content],
        ["neutralised", neutraliseDisables(content)],
      ] as const) {
        const path = join(dir, copy, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
    }
    const config = join(dir, "oxlintrc.json");
    writeFileSync(
      config,
      JSON.stringify({
        plugins: ["typescript"],
        categories: { correctness: "off" },
        rules: assertionConfig,
      }),
    );
    const result = spawnSync(
      oxlint,
      ["--config", config, "--format", "json", "written", "neutralised"],
      { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    if (result.error) throw result.error;
    return parseOxlintJson(result.stdout, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function hiddenCastSource(options: {
  root: string;
  // Every TypeScript file of the tree, for a whole-tree run.
  list: () => readonly string[];
}): Source {
  return (files) => {
    const ignored = ignorePatterns(options.root);
    const contents = new Map<string, string>();
    for (const file of files ?? options.list()) {
      const path = join(options.root, file);
      if (!typeScript.test(file) || !existsSync(path)) continue;
      if (ignored.some((pattern) => matchesGlob(file, pattern))) continue;
      const content = readFileSync(path, "utf8");
      if (neutraliseDisables(content) !== content) contents.set(file, content);
    }
    if (contents.size === 0) return [];
    const found = lintCopies(contents);
    const key = ({ rule, line, column }: Violation, file: string) =>
      `${file}:${line}:${column}:${rule}`;
    const reported = new Set(
      found
        .filter(({ file }) => file.startsWith("written/"))
        .map((v) => key(v, v.file.slice("written/".length))),
    );
    return found
      .filter(({ file }) => file.startsWith("neutralised/"))
      .flatMap((v) => {
        const file = v.file.slice("neutralised/".length);
        if (reported.has(key(v, file))) return [];
        const message = `${v.message} ${note}`;
        return [
          { file, rule: v.rule, line: v.line, column: v.column, message },
        ];
      });
  };
}
