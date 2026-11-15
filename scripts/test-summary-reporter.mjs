// Node test-runner custom reporter: yields one totals line after the run.
// Node emits a `test:summary` event per file and one run-wide summary with
// `data.file === undefined`; only the run-wide summary is reported here.
// https://nodejs.org/api/test.html#custom-reporters

export default async function* testSummaryReporter(source) {
  let totals;
  for await (const event of source) {
    if (event.type === "test:summary" && event.data.file === undefined) {
      totals = event.data.counts;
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
