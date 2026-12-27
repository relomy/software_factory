// Where run time goes: each run's time, from its start to its end, divided into phases, and each phase into the
// model's own time, tests and checks, and other. Every moment counts once, so the parts add up to the run time.
import type { Run } from "./evidence.ts";
import type { Span, Timeline, TurnSpan } from "./run-timeline.ts";

export const PHASES = [
  "writing",
  "reviewing",
  "fixing",
  "checks",
  "other",
  "unknown",
] as const;
export type Phase = (typeof PHASES)[number];

export const PHASE_LABELS: Record<Phase, string> = {
  writing: "Writing the change",
  reviewing: "Reviewing",
  fixing: "Fixing what the review found",
  checks: "The coordinator's checks",
  other: "Everything else",
  unknown: "Unknown",
};

export const PARTS = ["own", "checks", "other"] as const;
export type Part = (typeof PARTS)[number];

export const PART_LABELS: Record<Part, string> = {
  own: "Model's own time",
  checks: "Tests and checks",
  other: "Other",
};

export const OPERATIONS = ["implement", "review"] as const;
export type Operation = (typeof OPERATIONS)[number];

export interface PhaseTime {
  seconds: number;
  /** All zero for `unknown`, which is not split. */
  own: number;
  checks: number;
  other: number;
}

export interface PhasePeriod {
  /** Runs that ended, whose time is divided. */
  runs: number;
  /** Runs with no recorded end, left out. */
  unended: number;
  /** Runs with a record missing: what no record covers is unknown. */
  incomplete: number;
  seconds: number;
  phases: Record<Phase, PhaseTime>;
}

/** A phase's seconds in a period, or why there is no figure: a zero is printed only when no time is unknown. */
export function phaseSeconds(
  operation: Operation,
  period: PhasePeriod,
  phase: Phase,
): number | "none" | "not recorded" {
  // A pull request review has no turn that writes a change.
  if (operation === "review" && phase === "writing") return "none";
  const { seconds } = period.phases[phase];
  return seconds || !period.phases.unknown.seconds ? seconds : "not recorded";
}

export const OPERATION_TITLES: Record<Operation, string> = {
  implement: "Implement",
  review: "Review",
};

export interface OperationPhases {
  operation: Operation;
  current: PhasePeriod;
  before: PhasePeriod;
}

/** Whether there is a previous period to print beside an operation's figures. */
export const hasEarlier = (
  { before }: OperationPhases,
  recorded: boolean,
): boolean => recorded && before.runs > 0;

// The turn names, by the phase the model is in. A turn whose name is not here is unknown.
const TURNS: [RegExp, Phase][] = [
  [/^implementation-\d+(?:-continuation|-correction)?$/u, "writing"],
  [
    /^review-\d+(?:-standards|-continuation|-correction-(?:check|settle))?$/u,
    "reviewing",
  ],
  [/^review-\d+-correction-(?:fix|repair)$/u, "fixing"],
  // Screenshots, the pull request's text, and the turns after a failed check or a conflict.
  [
    /^review-\d+-correction(?:-(?:screenshots|retake|description))?$|^(?:correction|conflict)-\d+(?:-continuation|-correction)?$/u,
    "other",
  ],
];

const phaseOfTurn = (name: string): Phase =>
  TURNS.find(([pattern]) => pattern.test(name))?.[1] ?? "unknown";

const covers = (span: Span, from: number, to: number) =>
  span.from <= from && span.to >= to;

/** What one stretch of a run was: a turn first, then the coordinator's checks, then a setup command. */
function placeOf(
  { turns, checks, setups, incomplete }: Timeline,
  from: number,
  to: number,
): [Phase, Part] {
  const turn = turns.find((one) => covers(one, from, to));
  if (turn) return [phaseOfTurn(turn.name), partOf(turn, from, to)];
  if (checks.some((one) => covers(one, from, to))) return ["checks", "checks"];
  if (setups.some((one) => covers(one, from, to))) return ["other", "other"];
  // Between records: the coordinator's own work, unless a record is missing and it may have been anything.
  return [incomplete ? "unknown" : "other", "other"];
}

function partOf(turn: TurnSpan, from: number, to: number): Part {
  const running = turn.tools.filter((tool) => covers(tool, from, to));
  if (!running.length) return "own";
  return running.some((tool) => tool.checks) ? "checks" : "other";
}

const emptyPeriod = (): PhasePeriod => {
  const none = () => ({ seconds: 0, own: 0, checks: 0, other: 0 });
  return {
    runs: 0,
    unended: 0,
    incomplete: 0,
    seconds: 0,
    phases: {
      writing: none(),
      reviewing: none(),
      fixing: none(),
      checks: none(),
      other: none(),
      unknown: none(),
    },
  };
};

function addRun(
  period: PhasePeriod,
  start: number,
  end: number,
  timeline: Timeline,
) {
  period.runs += 1;
  if (timeline.incomplete) period.incomplete += 1;
  const { turns, checks, setups } = timeline;
  const spans: Span[] = [
    ...turns,
    ...turns.flatMap(({ tools }) => tools),
    ...checks,
    ...setups,
  ];
  const edges = [
    ...new Set(
      [start, end, ...spans.flatMap(({ from, to }) => [from, to])].filter(
        (edge) => edge >= start && edge <= end,
      ),
    ),
  ].sort((a, b) => a - b);
  let from = start;
  for (const to of edges.slice(1)) {
    const [phase, part] = placeOf(timeline, from, to);
    const seconds = (to - from) / 1000;
    const time = period.phases[phase];
    time.seconds += seconds;
    if (phase !== "unknown") time[part] += seconds;
    period.seconds += seconds;
    from = to;
  }
}

export type PhaseRun = Pick<Run, "operation" | "at" | "end" | "timeline">;

function periodOf(runs: PhaseRun[], operation: Operation) {
  const period = emptyPeriod();
  for (const { at, end, timeline, ...run } of runs) {
    if (run.operation !== operation) continue;
    if (end === undefined || !timeline) period.unended += 1;
    else addRun(period, at, end, timeline);
  }
  return period;
}

export const phaseTimes = (
  current: PhaseRun[],
  before: PhaseRun[],
): OperationPhases[] =>
  OPERATIONS.map((operation) => ({
    operation,
    current: periodOf(current, operation),
    before: periodOf(before, operation),
  }));
