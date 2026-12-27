// The time-by-phase breakdown as one page with no script and no remote file. It holds only this file's own words,
// the labels in phases.ts, the report's dates and repository name, and numbers.
import type { Report } from "../command-report.ts";
import { duration, share } from "./format.ts";
import {
  hasEarlier,
  OPERATION_TITLES,
  PART_LABELS,
  PARTS,
  PHASE_LABELS,
  PHASES,
  phaseSeconds,
  type OperationPhases,
  type Phase,
  type PhasePeriod,
} from "./phases.ts";

const STYLE = `
:root{color-scheme:light dark;--page:#fff;--text:#1a1d21;--muted:#5c6470;--line:#e3e6ea;--own:#3567c9;--checks:#c9761b;--other:#9aa1ab;--unknown:#c0392b}
@media (prefers-color-scheme: dark){:root{--page:#15171a;--text:#e6e8eb;--muted:#9aa3ae;--line:#2c3036;--own:#6f9bf0;--checks:#e9a049;--other:#6b727d;--unknown:#e36a5c}}
body{font:14px/1.45 system-ui,sans-serif;background:var(--page);color:var(--text);max-width:820px;margin:0 auto;padding:20px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 2px;border-top:1px solid var(--line);padding-top:14px}
p,.note{color:var(--muted);margin:2px 0 8px;font-size:12px}
.row{display:grid;grid-template-columns:200px 1fr 150px;gap:10px;align-items:center;margin:8px 0}
.bar{display:flex;height:16px}.bar.previous{height:6px;margin-top:2px;opacity:.55}
.bar i{display:block;height:100%}
.n{text-align:right;font-variant-numeric:tabular-nums}.n small{display:block;color:var(--muted)}
.key{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--muted)}
.key i{display:inline-block;width:10px;height:10px;margin-right:5px}
.own{background:var(--own)}.checks{background:var(--checks)}.other{background:var(--other)}
.unknown{background:repeating-linear-gradient(45deg,var(--unknown) 0 3px,transparent 3px 6px)}
@media (max-width:560px){.row{grid-template-columns:1fr 110px}.row>span:first-child{grid-column:1/-1}}
`;

const escaped = (text: string) =>
  text.replace(/[&<>"]/gu, (char) => `&#${char.codePointAt(0)};`);

function bar(period: PhasePeriod, phase: Phase, name: string) {
  const time = period.phases[phase];
  const parts =
    phase === "unknown"
      ? [["unknown", time.seconds] as const]
      : PARTS.map((part) => [part, time[part]] as const);
  return `<div class="${name}">${parts
    .map(
      ([part, seconds]) =>
        `<i class="${part}" style="width:${period.seconds ? ((100 * seconds) / period.seconds).toFixed(2) : 0}%" title="${part === "unknown" ? PHASE_LABELS.unknown : PART_LABELS[part]}: ${share(seconds, period.seconds)}"></i>`,
    )
    .join("")}</div>`;
}

/** A phase's parts, as shares of all the period's run time. */
function split(period: PhasePeriod, phase: Phase) {
  const time = period.phases[phase];
  return `model ${share(time.own, period.seconds)}, tests and checks ${share(time.checks, period.seconds)}, other ${share(time.other, period.seconds)}`;
}

function row(one: OperationPhases, phase: Phase, recorded: boolean) {
  const { operation, current, before } = one;
  const time = current.phases[phase];
  const figure = (period: PhasePeriod) => {
    const seconds = phaseSeconds(operation, period, phase);
    return typeof seconds === "number"
      ? `${share(seconds, period.seconds)} · ${duration(seconds)}`
      : seconds;
  };
  const earlier = hasEarlier(one, recorded);
  const inside =
    phase === "unknown" || !time.seconds
      ? ""
      : `<div class="note">${split(current, phase)}${earlier && before.phases[phase].seconds ? `; previous: ${split(before, phase)}` : ""}</div>`;
  return `<div class="row"><span>${PHASE_LABELS[phase]}</span><div>${bar(current, phase, "bar")}${earlier ? bar(before, phase, "bar previous") : ""}${inside}</div><span class="n">${figure(current)}<small>previous ${earlier ? figure(before) : "not recorded"}</small></span></div>`;
}

function section(operation: OperationPhases, recorded: boolean) {
  const { current, before } = operation;
  const title = OPERATION_TITLES[operation.operation];
  if (!current.runs)
    return `<h2>${title}</h2><p>not recorded${current.unended ? ` (${current.unended} runs with no recorded end)` : ""}</p>`;
  const earlier = hasEarlier(operation, recorded)
    ? `${before.runs} runs, ${duration(before.seconds)}`
    : "not recorded";
  return `<h2>${title}: ${current.runs} runs, ${duration(current.seconds)}</h2>
<p>Previous: ${earlier}. Left out, no recorded end: ${current.unended}. Runs with a record missing: ${current.incomplete}.</p>
${PHASES.map((phase) => row(operation, phase, recorded)).join("\n")}`;
}

export function renderHtml({ range, previous, repo, phases }: Report): string {
  const heading = `Factory run time by phase, ${range.since} to ${range.until} (UTC)${repo ? `, ${escaped(repo)}` : ""}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title><style>${STYLE}</style></head><body>
<h1>${heading}</h1>
<p>Shares are of run time. The thin bar is the previous period, ${previous.since} to ${previous.until}${previous.evidence === "partial" ? ", which has only partial evidence" : ""}. Where a period has unknown time, its named phases may be too low by up to that much.</p>
<div class="key">${PARTS.map((part) => `<span><i class="${part}"></i>${PART_LABELS[part]}</span>`).join("")}<span><i class="unknown"></i>${PHASE_LABELS.unknown}</span></div>
${phases.map((operation) => section(operation, previous.evidence !== "none")).join("\n")}
</body></html>
`;
}
