import { relative, resolve } from "node:path";

// Report execution-ordered failures and finish with a single totals line.
// Node emits a `test:summary` event per file and one run-wide summary with
// `data.file === undefined`; only the run-wide summary is reported here.
// https://nodejs.org/api/test.html#custom-reporters

export interface SummaryCounts {
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  cancelled: number;
}

interface FailureError {
  failureType?: string;
  message?: string;
  cause?: { message?: string };
}

// The part of each Node test event this reporter reads; other events pass through unread.
export type ReporterEvent =
  | {
      type: "test:dequeue";
      data: { nesting: number; name: string; file?: string };
    }
  | {
      type: "test:complete";
      data: {
        nesting: number;
        name: string;
        file?: string;
        todo?: boolean | string;
        details: { passed: boolean; error?: FailureError };
      };
    }
  | {
      type: "test:summary";
      data: { file: string | undefined; counts: SummaryCounts };
    }
  | {
      type: "test:pass";
      data: {
        nesting: number;
        name?: string;
        file?: string;
        skip?: boolean | string;
      };
    };

export default async function* testSummaryReporter(
  source: AsyncIterable<ReporterEvent>,
) {
  let totals: SummaryCounts | undefined;
  // Off by default so local output stays one line; the macOS CI job sets it so
  // its log names every skipped test and why (docs/ci.md).
  const listSkips = Boolean(process.env.FACTORY_LIST_SKIPS);
  const skips: string[] = [];
  for await (const event of source) {
    const { type, data } = event;
    // The parent runner names file wrappers by path. Subtests have their
    // declared name and report independently of declaration-ordered dots.
    if (
      (type === "test:dequeue" || type === "test:complete") &&
      data.nesting === 0 &&
      data.file &&
      resolve(data.name) === data.file
    ) {
      process.send?.({ file: data.file, active: type === "test:dequeue" });
    }
    if (
      type === "test:complete" &&
      data.details.passed === false &&
      !data.todo
    ) {
      const { error } = data.details;
      if (error?.failureType !== "subtestsFailed") {
        const file = data.file
          ? relative(process.cwd(), data.file)
          : "(unknown file)";
        const reason = error?.cause?.message ?? error?.message ?? "test failed";
        process.stderr.write(`\n${file} — ${data.name}\n  ${reason}\n`);
      }
    }
    if (listSkips && type === "test:pass" && data.skip && data.name) {
      const file = data.file
        ? relative(process.cwd(), data.file)
        : "(unknown file)";
      const reason =
        typeof data.skip === "string" ? data.skip : "no reason given";
      skips.push(`skipped: ${file} — ${data.name}: ${reason}\n`);
    }
    if (type === "test:summary" && data.file === undefined) {
      totals = data.counts;
    }
  }
  if (totals === undefined) {
    return;
  }
  if (skips.length > 0) yield skips.join("");
  yield formatTotals(totals);
}

function formatTotals(counts: SummaryCounts) {
  const parts = [
    `tests ${counts.tests}`,
    `pass ${counts.passed}`,
    `fail ${counts.failed}`,
    `skipped ${counts.skipped}`,
    `todo ${counts.todo}`,
  ];
  if (counts.cancelled > 0) {
    parts.push(`cancelled ${counts.cancelled}`);
  }
  return `${parts.join(" · ")}\n`;
}
