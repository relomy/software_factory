// Which parts of a comment's Markdown GitHub shows as code, so that what makes model text inert changes prose only.
//
// The two mistakes do not cost the same: prose taken for code keeps a live mention, or a tag that hides the comment
// below it, while code taken for prose shows a stray character. So only fenced blocks and code spans that are certain
// are code, and everything else is prose. Where the block structure itself is in doubt (a tab in a line's prefix, raw
// HTML around a fence, a footnote definition), nothing from that line on is code: a fence missed there would have its
// closer read as an opener.
//
// This is not a Markdown parser. It reads quotes, list items, fences and paragraphs, as CommonMark nests them. A parser
// package is not used because the factory user's checkout is fast-forwarded without an install.

interface Line {
  start: number;
  text: string;
}
type Range = [number, number];
type Container =
  | { quote: true }
  | { quote: false; width: number; empty: boolean };
interface Paragraph {
  lines: Line[];
  table: boolean;
}

// Deeper nesting on one line is doubt too: each level rescans the line.
const MAX_OPENED = 32;
const BLANK = /^[ \t]*$/u;
const QUOTE = /^ {0,3}> ?/u;
const LIST_MARKER = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/u;
const THEMATIC = /^ {0,3}([-*_])(?: *\1){2,} *$/u;
const HEADING = /^ {0,3}#{1,6}(?: |$)/u;
const SETEXT = /^ {0,3}(?:=+|-+) *$/u;
// GitHub reads a footnote definition as a block with its own continuation lines, which this does not follow.
const FOOTNOTE = /^ {0,3}\[\^[^\]]*\]:/u;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const INDENTED = /^ {4}/u;
const TABLE_DELIMITER = /^(?=.*-)(?=.*[|:])[|:\- ]+$/u;
const TABBED_PREFIX = /^(?:[ >*+-]|\d{1,9}[.)])*\t/u;
const TABBED_FENCE = /^ *\t[ \t]*(?:```|~~~)/u;
const FENCE_OR_CONTAINER = /```|~~~|^ {0,3}(?:>|(?:[-*+]|\d{1,9}[.)])(?: |$))/u;
// The lines that start a block of raw HTML running to a blank line: a block element's tag, and any other complete tag
// alone on its line, which does not interrupt a paragraph.
const HTML_BLOCK =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?: |\/?>|$)/iu;
const HTML_TAG_LINE =
  /^ {0,3}<(?:[A-Za-z][A-Za-z0-9-]*(?: +[A-Za-z_:][\w:.-]*(?: *= *(?:[^ "'=<>`]+|'[^']*'|"[^"]*"))?)* *\/?|\/[A-Za-z][A-Za-z0-9-]* *)> *$/u;
// CommonMark versions disagree on whether these start one.
const HTML_DOUBT =
  /^ {0,3}<(?:\/?(?:[Ss]earch|[Ss]ource|[Tt]extarea)(?![\w-])|![a-z])/u;
// The kinds that run past a blank line, each with what ends it.
const RAW_HTML: [RegExp, RegExp][] = [
  [/^ {0,3}<(?:pre|script|style)(?:[ >]|$)/iu, /<\/(?:pre|script|style)>/iu],
  [/^ {0,3}<!--/u, /-->/u],
  [/^ {0,3}<\?/u, /\?>/u],
  [/^ {0,3}<!\[CDATA\[/u, /\]\]>/u],
  [/^ {0,3}<![A-Z]/u, />/u],
];

// The containers a line continues, and what is left of the line inside them.
function matchContainers(containers: Container[], text: string) {
  let rest = text;
  let depth = 0;
  for (const container of containers) {
    if (container.quote) {
      const marker = QUOTE.exec(rest);
      if (!marker) break;
      rest = rest.slice(marker[0].length);
    } else {
      const indent = rest.length - rest.replace(/^ +/u, "").length;
      const blank = BLANK.test(rest);
      if (indent >= container.width) rest = rest.slice(container.width);
      // A blank line indented less goes on with an item only once the item has content.
      else if (!blank || container.empty) break;
      container.empty &&= blank;
    }
    depth += 1;
  }
  return { depth, rest };
}

// A list interrupts a paragraph only with a bullet or the number 1, and only with text after it.
function interrupts(marker: string, content: string) {
  return !BLANK.test(content) && (!/\d/u.test(marker) || /^1\D/u.test(marker));
}

function listItem(marker: RegExpExecArray, text: string) {
  const [all, indent = "", bullet = "", spaces = ""] = marker;
  const content = text.slice(all.length);
  // Five spaces or more start an indented code block one column past the marker.
  const wide = spaces.length > 4 || BLANK.test(content);
  const width = indent.length + bullet.length + (wide ? 1 : spaces.length);
  return {
    container: { quote: false, width, empty: BLANK.test(content) } as const,
    rest: text.slice(width),
  };
}

// The quotes and list items a line opens, `undefined` where that is in doubt. `inParagraph` is whether it would interrupt one, `undefined` inside a table,
// where GitHub's answer for a list that cannot interrupt is not known here.
function openContainers(text: string, inParagraph: boolean | undefined) {
  const opened: Container[] = [];
  let rest = text;
  while (!THEMATIC.test(rest)) {
    if (opened.length > MAX_OPENED) return undefined;
    const quote = QUOTE.exec(rest);
    if (quote) {
      opened.push({ quote: true });
      rest = rest.slice(quote[0].length);
      continue;
    }
    const marker = LIST_MARKER.exec(rest);
    if (!marker) break;
    if (
      !opened.length &&
      inParagraph !== false &&
      !interrupts(marker[2] ?? "", rest.slice(marker[0].length))
    ) {
      if (inParagraph === undefined) return undefined;
      break;
    }
    const item = listItem(marker, rest);
    opened.push(item.container);
    rest = item.rest;
  }
  return { opened, rest };
}

// Whether a line starts raw HTML, or may.
const startsHtml = (rest: string, inParagraph: boolean) =>
  RAW_HTML.some(([start]) => start.test(rest)) ||
  HTML_BLOCK.test(rest) ||
  HTML_DOUBT.test(rest) ||
  (!inParagraph && HTML_TAG_LINE.test(rest));

// Whether a line ends a paragraph whose containers it does not repeat. There, a tag alone on its line does.
const startsBlock = (rest: string) =>
  THEMATIC.test(rest) ||
  HEADING.test(rest) ||
  startsHtml(rest, false) ||
  fenceRun(rest) !== undefined;

function fenceRun(rest: string) {
  const open = FENCE.exec(rest);
  const run = open?.[1];
  if (!run || (run.startsWith("`") && rest.slice(open[0].length).includes("`")))
    return undefined;
  return run;
}

// Reads the block structure line by line, collecting the fenced lines and the runs of lines that may hold code spans.
class Blocks {
  readonly fenced: Range[] = [];
  readonly paragraphs: Paragraph[] = [];
  private containers: Container[] = [];
  private paragraph: Paragraph | undefined;
  private fence: string | undefined;
  private html = false;
  // What ends the block of raw HTML that is open, for the kinds that run past a blank line.
  private rawEnd: RegExp | undefined;

  // False when the structure from this line on is in doubt.
  read(line: Line): boolean {
    const certain = this.readLine(line);
    // The unread lines may make the open paragraph a table.
    if (!certain && this.paragraph) this.paragraph.table = true;
    return certain;
  }

  private readLine(line: Line): boolean {
    const { depth, rest } = matchContainers(this.containers, line.text);
    const inside = depth === this.containers.length;
    if (this.fence) {
      if (inside) return this.readFenced(line, rest, this.fence);
      // The container ended, and the fence with it.
      this.fence = undefined;
    }
    if (this.rawEnd) {
      // Where a container's end would end the block is not followed.
      if (!inside) return false;
      if (this.rawEnd.test(rest)) this.rawEnd = undefined;
      return true;
    }
    if (TABBED_PREFIX.test(line.text)) return false;
    if (BLANK.test(rest)) {
      this.containers.length = depth;
      this.paragraph = undefined;
      this.html = false;
      return true;
    }
    if (this.html) return inside && !FENCE_OR_CONTAINER.test(rest);
    return this.readContent(line, depth, rest);
  }

  private readFenced(line: Line, rest: string, fence: string) {
    if (TABBED_FENCE.test(rest)) return false;
    const end = line.start + line.text.length;
    this.fenced.push([end - rest.length, end]);
    const closer = /^ {0,3}(`+|~+)[ \t]*$/u.exec(rest)?.[1];
    if (closer?.startsWith(fence)) this.fence = undefined;
    return true;
  }

  private readContent(line: Line, depth: number, text: string) {
    const inside = depth === this.containers.length;
    const table = this.paragraph?.table === true;
    const found = openContainers(
      text,
      inside && this.paragraph ? (table ? undefined : true) : false,
    );
    if (!found || FOOTNOTE.test(found.rest)) return false;
    const { opened, rest } = found;
    if (opened.length || !inside) {
      // A line that goes on with a paragraph keeps the containers it does not repeat.
      if (!opened.length && this.paragraph && !startsBlock(rest)) {
        this.paragraph.lines.push(line);
        this.paragraph.table ||= TABLE_DELIMITER.test(rest.trimStart());
        return !table;
      }
      this.containers = [...this.containers.slice(0, depth), ...opened];
      this.paragraph = undefined;
    }
    if (BLANK.test(rest)) return true;
    return this.readLeaf(line, rest);
  }

  private readLeaf(line: Line, rest: string) {
    const end = line.start + line.text.length;
    const table = this.paragraph?.table === true;
    // A table is no paragraph: any tag alone on its line ends it, and a `===` line is one more row.
    if (table && (startsHtml(rest, false) || SETEXT.test(rest))) return false;
    // An indented code block, or more of a paragraph. Both are read for code spans.
    if (INDENTED.test(rest)) {
      // It goes on with a paragraph but not with a table.
      if (this.paragraph?.table) return false;
      if (this.paragraph) this.paragraph.lines.push(line);
      else this.paragraphs.push({ lines: [line], table: false });
      return true;
    }
    const fence = fenceRun(rest);
    if (fence) {
      this.fenced.push([end - rest.length + rest.indexOf(fence), end]);
      this.fence = fence;
      this.paragraph = undefined;
      return true;
    }
    if (startsHtml(rest, this.paragraph !== undefined))
      return this.readHtml(rest);
    if (THEMATIC.test(rest) || (this.paragraph && SETEXT.test(rest))) {
      this.paragraph = undefined;
      return true;
    }
    if (HEADING.test(rest)) {
      this.paragraphs.push({ lines: [line], table: false });
      this.paragraph = undefined;
      return true;
    }
    if (this.paragraph) {
      this.paragraph.lines.push(line);
      this.paragraph.table ||= TABLE_DELIMITER.test(rest);
    } else {
      this.paragraph = { lines: [line], table: false };
      this.paragraphs.push(this.paragraph);
    }
    return true;
  }

  private readHtml(rest: string) {
    if (HTML_DOUBT.test(rest)) return false;
    this.paragraph = undefined;
    const raw = RAW_HTML.find(([start]) => start.test(rest));
    if (raw) {
      if (!raw[1].test(rest)) this.rawEnd = raw[1];
      return true;
    }
    this.html = true;
    return !FENCE_OR_CONTAINER.test(rest.trimStart().slice(1));
  }
}

// In order of precedence: an escape, a backtick run, then the inline constructs that keep their backticks literal.
const INLINE =
  /\\[\s\S]|`+|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[A-Za-z/!](?:"[^"]*"|'[^']*'|[^<>"'])*>|\]\((?:"[^"]*"|'[^']*'|<[^<>\n]*>|\((?:[^()]|\([^()]*\))*\)|[^()"'<])*\)|(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|www\.)[^\s<]*/gu;

// The code spans of one stretch of inline text.
function spans(text: string, offset: number) {
  const found: Range[] = [];
  const tokens = new RegExp(INLINE);
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const [match] = token;
    if (match.startsWith("`")) {
      const closer = new RegExp(`(?<!\`)${match}(?!\`)`, "gu");
      closer.lastIndex = tokens.lastIndex;
      // After a run with no closer, GitHub can miss the closer of a later span, so none after it is certain.
      if (!closer.exec(text)) break;
      tokens.lastIndex = closer.lastIndex;
      found.push([offset + token.index, offset + closer.lastIndex]);
    } else if (!match.startsWith("\\") && match.includes("`")) {
      // Whether GitHub reads this construct or the backtick in it is in doubt, and so is every later pairing.
      break;
    }
  }
  return found;
}

// A table reads each cell on its own, and it is not certain here what is a table. So in a paragraph that may hold one,
// or that a quote marker continues, a span is code only when reading each cell of each line finds it too.
function paragraphSpans(markdown: string, { lines, table }: Paragraph) {
  const [first] = lines;
  const last = lines.at(-1);
  if (!first || !last) return [];
  const whole = spans(
    markdown.slice(first.start, last.start + last.text.length),
    first.start,
  );
  const strict =
    table ||
    lines.some(
      ({ text }, index) =>
        /^[ >]*\|/u.test(text) || (index > 0 && QUOTE.test(text)),
    );
  if (!strict) return whole;
  const cells = new Set(
    lines.flatMap(({ text, start }) =>
      [...text.matchAll(/(?:\\[\s\S]|[^|\\])+\\?/gu)].flatMap((cell) =>
        spans(cell[0], start + cell.index).map(String),
      ),
    ),
  );
  return whole.filter((range) => cells.has(String(range)));
}

function codeRanges(markdown: string): Range[] {
  const blocks = new Blocks();
  for (const line of markdown.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu))
    if (!blocks.read({ start: line.index, text: line[1] ?? "" })) break;
  return [
    ...blocks.fenced,
    ...blocks.paragraphs.flatMap((paragraph) =>
      paragraphSpans(markdown, paragraph),
    ),
  ];
}

/** `markdown` with each match of the global `pattern` outside its code replaced by what `replace` returns for it. The
 * pattern sees each character of code as U+0001, which is no letter, space or punctuation it should act on. A match
 * `replace` returns unchanged keeps the text as written, code included. */
export function replaceOutsideCode(
  markdown: string,
  pattern: RegExp,
  replace: (match: RegExpExecArray) => string,
): string {
  // By UTF-16 unit, as the ranges and match indexes count.
  const units = markdown.split("");
  for (const [start, end] of codeRanges(markdown))
    for (let index = start; index < end; index += 1)
      if (units[index] !== "\n" && units[index] !== "\r")
        units[index] = "\u0001";
  let out = "";
  let done = 0;
  for (const match of units.join("").matchAll(pattern)) {
    const replaced = replace(match);
    if (replaced === match[0]) continue;
    out += markdown.slice(done, match.index) + replaced;
    done = match.index + match[0].length;
  }
  return out + markdown.slice(done);
}
