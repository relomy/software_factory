import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const IGNORE = "<!-- docs-paths: ignore-next-line -->";
const PLACEHOLDER = /[<{}$…]/;
const TOP_LEVEL = /^[^/]+\//;

function globPattern(pattern: string) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (
      character === "*" &&
      pattern[index + 1] === "*" &&
      pattern[index + 2] === "/"
    ) {
      source += "(?:.*/)?";
      index += 2;
    } else if (character === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (character === "*") source += "[^/]*";
    else source += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

function existsPath(candidate: string, files: Set<string>) {
  const clean = candidate.replace(/^\.\//, "");
  if (clean.includes("*"))
    return [...files].some((file) => globPattern(clean).test(file));
  return (
    files.has(clean) ||
    [...files].some((file) => file.startsWith(`${clean.replace(/\/$/, "")}/`))
  );
}

function pathCandidate(raw: string) {
  return raw.replace(/^[`'"]+/, "").replace(/[),.;:!?`'"]+$/, "");
}

export interface PathHit {
  line: number;
  path: string;
  context: string;
}

export function scanMarkdown(source: string, text: string, files: Set<string>) {
  const tracked = files instanceof Set ? files : new Set<string>(files);
  const topDirectories = new Set(
    [...tracked]
      .filter((file) => file.includes("/"))
      .map((file) => file.split("/")[0]),
  );
  const lines = text.split(/\r?\n/);
  const hits: PathHit[] = [];
  function check(candidate: string, line: number, context: string) {
    const value = pathCandidate(candidate);
    if (!value || PLACEHOLDER.test(value)) return;
    if (context === "prose" && !TOP_LEVEL.test(value)) return;
    if (context === "link") {
      if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(value)) return;
      const local = normalize(join(dirname(source), value.split(/[?#]/, 1)[0]!))
        .split(sep)
        .join("/");
      if (local.startsWith("../") || local === "..") return;
      if (!existsPath(local, files))
        hits.push({ line, path: value, context: "prose" });
      return;
    }
    const root = value
      .replace(/^(?:(?:\.\.?)[/])+/, "")
      .replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, "");
    if (!topDirectories.has(root.split("/")[0]) || existsPath(root, files))
      return;
    hits.push({ line, path: value, context });
  }
  let fence: string | null = null;
  let ignored = false;
  lines.forEach((line, index) => {
    if (ignored) {
      ignored = false;
      return;
    }
    if (line.includes(IGNORE)) {
      ignored = true;
      return;
    }
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch && !fence) {
      fence = fenceMatch[1]!;
      return;
    }
    if (
      fenceMatch &&
      fence &&
      fenceMatch[1]![0] === fence[0] &&
      fenceMatch[1]!.length >= fence.length &&
      line.slice(fenceMatch[0].length).trim() === ""
    ) {
      fence = null;
      return;
    }
    const context = fence ? "fenced" : "prose";
    let remaining = line;
    remaining = remaining.replace(
      /\[([^\]]*)\]\(([^\s)]*)(?:\s+[^)]*)?\)/g,
      (whole: string, _label: string, target: string) => {
        check(target, index + 1, "link");
        return " ".repeat(whole.length);
      },
    );
    const reference = remaining.match(/^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/);
    if (reference) {
      check(reference[1]!, index + 1, "link");
      remaining = "";
    }
    remaining = remaining.replace(
      /`+([^`\n]+)`+/g,
      (whole: string, span: string) => {
        for (const token of span.trim().split(/\s+/))
          check(token, index + 1, context);
        return " ".repeat(whole.length);
      },
    );
    for (const match of remaining.matchAll(/(?:^|\s)([^\s`]+)/g))
      check(match[1]!, index + 1, context);
  });
  return hits;
}

export function main({
  root = process.cwd(),
  error = console.error,
}: { root?: string; error?: (message: string) => void } = {}) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--", "*.md", "**/*.md"],
    { cwd: root },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: root })
      .toString()
      .split("\0")
      .filter(Boolean),
  );
  let total = 0;
  for (const file of files) {
    const hits = scanMarkdown(
      file,
      readFileSync(resolve(root, file), "utf8"),
      tracked,
    );
    total += hits.length;
    for (const hit of hits)
      error(`${file}:${hit.line}: missing path ${hit.path}`);
  }
  return total ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main();
