import { relative, resolve } from "node:path";

// Report execution-ordered failures and finish with a single totals line.
// Node emits a `test:summary` event per file and one run-wide summary with
// `data.file === undefined`; only the run-wide summary is reported here.
// https://nodejs.org/api/test.html#custom-reporters

export default async function* testSummaryReporter(source) {
  let totals;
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
    if (type === "test:summary" && data.file === undefined) {
      totals = data.counts;
    }
  }
  if (totals === undefined) {
    return;
  }
  yield formatTotals(totals);
}

function formatTotals(counts) {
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
