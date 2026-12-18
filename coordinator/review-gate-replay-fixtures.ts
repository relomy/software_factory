// The 13 runs the review gate held before the `unverified` level, as published, with the level a reviewer who follows the
// new prompt gives each held row (#1214). `held` is what the stricter gate must decide.
import type { ReviewAudit } from "./review-audit.ts";
import type { ReviewCriterion } from "./review-findings.ts";

export interface ReplayRun {
  run: string;
  pullRequest: string;
  /** The title suffix for the four runs that pointed at a real defect. */
  defect?: string;
  criteria: ReviewCriterion[];
  couldNotRun?: { command: string; error: string }[];
  unresolvedRequiredFinding?: boolean;
  held: boolean;
}

const row = (
  criterion: string,
  evidence: ReviewCriterion["evidence"],
  reason: string,
  extra: Partial<ReviewCriterion> = {},
): ReviewCriterion => ({
  criterion,
  evidence,
  location: "-",
  reason,
  ...extra,
});
const sandbox = (criterion: string, reason: string, command: string) =>
  row(criterion, "unverified", reason, { barrier: "sandbox", command });

export const REPLAY_RUNS: ReplayRun[] = [
  {
    run: "#1194",
    pullRequest: "#1203",
    criteria: [
      row(
        "The PR body lists every `!`, `as` and fixture-annotation edit",
        "partial",
        "list complete; advisory count wrong (11 vs 13)",
      ),
    ],
    held: true,
  },
  {
    run: "#676",
    pullRequest: "#1206",
    criteria: [
      sandbox(
        "typecheck, lint, boundaries, docs:paths and format:check pass; the test inventory changes only by the new tests",
        "did not run the full suite or the test inventory",
        "npm test (full suite)",
      ),
    ],
    couldNotRun: [
      {
        command: "npm test (full suite)",
        error:
          "Not run in this review; the coordinator re-runs checks on the resulting commit",
      },
    ],
    held: true,
  },
  {
    run: "#1209",
    pullRequest: "#1210",
    criteria: [
      sandbox(
        "The test passes both on main (.mjs) and with #1203 applied (.ts)",
        "simulated #1203, did not run its real head",
        "run the test at #1203's real head in a scratch worktree",
      ),
    ],
    couldNotRun: [
      {
        command: "run the test at #1203's real head in a scratch worktree",
        error:
          "No GitHub access in this sandbox to fetch #1203's head; simulated with a local rename instead",
      },
    ],
    held: false,
  },
  {
    run: "capture_workflow#321",
    pullRequest: "#328",
    criteria: [
      sandbox(
        "Quality script, full suite and 10-run batch pass",
        "did not repeat the 10-run batch",
        "10-run batch",
      ),
    ],
    held: true,
  },
  {
    run: "factory_ops#118",
    pullRequest: "#216",
    criteria: [
      row(
        "No sudo -u factory call in scripts/ or docs/ runs without the shared environment reset",
        "partial",
        "`-H` sites declined as out of scope",
      ),
      row(
        "the operator runs the host check once and records it in the PR Evidence",
        "unverified",
        "the agent must not run it",
        {
          barrier: "human-step",
          command: "read-only doctor run on the real host",
        },
      ),
    ],
    couldNotRun: [
      {
        command: "read-only doctor run on the real host",
        error:
          "Host actions need explicit operator authorization; the agent must not run it.",
      },
    ],
    held: true,
  },
  {
    run: "factory_ops#195",
    pullRequest: "#205",
    criteria: [
      sandbox(
        "Screenshots at 390 and 1440 px and test:browser",
        "no browser in the sandbox; the author must run them",
        "npm run test:browser",
      ),
    ],
    couldNotRun: [
      {
        command: "npm run test:browser",
        error: "no Playwright browser in the sandbox",
      },
    ],
    held: false,
  },
  {
    run: "factory_ops#204",
    pullRequest: "#209",
    criteria: [
      sandbox(
        "Browser review on a phone width with screenshots in the PR",
        "needs the real host and a browser",
        "browser review on a phone width",
      ),
    ],
    unresolvedRequiredFinding: true,
    held: true,
  },
  {
    run: "#1080",
    pullRequest: "#1083",
    criteria: [
      row(
        "After merge, re-run triage on #264's case as a spot check",
        "unverified",
        "only after merge, against live triage",
        { barrier: "human-step" },
      ),
    ],
    held: false,
  },
  {
    run: "#1046",
    pullRequest: "#1055",
    criteria: [
      row(
        "Set only for .NET targets, not others",
        "partial",
        "set in every sandbox, no per-target detection; maintainers may confirm",
      ),
    ],
    held: true,
  },
  {
    run: "#1094",
    pullRequest: "#1106",
    defect: "#1094",
    criteria: [
      row(
        "Structured result exactly as the model submitted it",
        "partial",
        "the summary holds the normalised result",
      ),
      sandbox(
        "npm test passes",
        "only touched tests, lint, format and typecheck ran",
        "npm test",
      ),
    ],
    held: true,
  },
  {
    run: "#1096",
    pullRequest: "#1167",
    defect: "#1096",
    criteria: [
      row(
        "No change to which results the schema accepts",
        "partial",
        "a null `verdict` now validates; the ordinary-run shape check is untested",
      ),
    ],
    held: true,
  },
  {
    run: "#1136",
    pullRequest: "#1138",
    defect: "#1136",
    criteria: [
      row(
        "Arguments of all three operations compared with what the receiver's coordinator step passes today",
        "unverified",
        "factory_ops 954eb1e not available to compare against",
        { barrier: "input" },
      ),
    ],
    held: true,
  },
  {
    run: "nba_sheet#250",
    pullRequest: "#254",
    defect: "nba_sheet#250",
    criteria: [
      row(
        "Existing lock, cooldown and block handling cover the NFL page load",
        "partial",
        "a blocked NFL page does not start the cooldown",
      ),
    ],
    held: true,
  },
];

export const auditOf = (
  couldNotRun: { command: string; error: string }[] = [],
): ReviewAudit => ({
  commandsRun: [],
  red: [],
  claims: [],
  risks: [],
  defects: [],
  couldNotRun,
});
