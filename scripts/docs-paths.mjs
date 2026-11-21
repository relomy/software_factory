import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const IGNORE = "<!-- docs-paths: ignore-next-line -->";
const PLACEHOLDER = /[<{}$…]/;
const TOP_LEVEL = /^[^/]+\//;

function globPattern(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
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

function existsPath(candidate, files) {
  const clean = candidate.replace(/^\.\//, "");
  if (clean.includes("*"))
    return [...files].some((file) => globPattern(clean).test(file));
  return (
    files.has(clean) ||
    [...files].some((file) => file.startsWith(`${clean.replace(/\/$/, "")}/`))
  );
}

function pathCandidate(raw) {
  return raw.replace(/[),.;:!?]+$/, "").replace(/[`'"]+$/, "");
}

function check(candidate, files, topDirectories, source, line, context, hits) {
  const value = pathCandidate(candidate);
  if (!value || PLACEHOLDER.test(value)) return;
  if (context === "prose" && !TOP_LEVEL.test(value)) return;
  if (context === "link") {
    if (/^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(value)) return;
    const local = normalize(join(dirname(source), value.split(/[?#]/, 1)[0]))
      .split(sep)
      .join("/");
    if (local.startsWith("../") || local === "..") return;
    if (!existsPath(local, files))
      hits.push({ line, path: value, context: "prose" });
    return;
  }
  const root = value.replace(/^[./]+/, "");
  if (!topDirectories.has(root.split("/")[0]) || existsPath(root, files))
    return;
  hits.push({ line, path: value, context });
}

export function scanMarkdown(source, text, files) {
  const tracked = files instanceof Set ? files : new Set(files);
  const topDirectories = new Set(
    [...tracked]
      .filter((file) => file.includes("/"))
      .map((file) => file.split("/")[0])
  );
  const lines = text.split(/\r?\n/);
  const hits = [];
  let fence = null;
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
      fence = fenceMatch[1];
      return;
    }
    if (
      fenceMatch &&
      fence &&
      fenceMatch[1][0] === fence[0] &&
      fenceMatch[1].length >= fence.length &&
      line.slice(fenceMatch[0].length).trim() === ""
    ) {
      fence = null;
      return;
    }
    const context = fence ? "fenced" : "prose";
    for (const match of line.matchAll(
      /\[([^\]]*)\]\(([^\s)]*)(?:\s+[^)]*)?\)/g
    ))
      check(match[2], tracked, topDirectories, source, index + 1, "link", hits);
    const reference = line.match(/^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/);
    if (reference)
      check(
        reference[1],
        tracked,
        topDirectories,
        source,
        index + 1,
        "link",
        hits
      );
    for (const match of line.matchAll(/`+([^`\n]+)`+/g)) {
      const candidate = match[1].trim().split(/\s+/)[0];
      check(
        candidate,
        tracked,
        topDirectories,
        source,
        index + 1,
        context,
        hits
      );
    }
    if (fence) {
      for (const match of line.matchAll(/(?:^|\s)([^\s`]+)/g))
        check(
          match[1],
          tracked,
          topDirectories,
          source,
          index + 1,
          "fenced",
          hits
        );
    }
  });
  return hits;
}

export function main({ root = process.cwd(), error = console.error } = {}) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--", "*.md", "**/*.md"],
    { cwd: root }
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: root })
      .toString()
      .split("\0")
      .filter(Boolean)
  );
  let total = 0;
  for (const file of files) {
    const hits = scanMarkdown(
      file,
      readFileSync(resolve(root, file), "utf8"),
      tracked
    );
    total += hits.length;
    for (const hit of hits)
      error(`${file}:${hit.line}: missing path ${hit.path}`);
  }
  return total ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main();
