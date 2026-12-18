// The structured audit a reviewer returns beside its findings (`reviewed` result): the commands it ran, the claims of the
// pull request body it checked, the risks it probed, the defects it found and what it could not run. This module holds
// the audit's shape check, the flags the coordinator raises over it, and the gaps worth asking the model to fill. The
// flags never hold the pull request; the gate counts them (`review-gate.ts`).

import type { ModelCommand } from "./model-commands.ts";
import { unsettledBodyLines } from "./review-audit-body.ts";

export const AUDIT_COMMAND_RESULTS = ["passed", "failed", "error"] as const;
export const CLAIM_VERDICTS = ["verified", "refuted", "unverifiable"] as const;
export const AUDIT_DEFECT_STATUSES = ["fixed", "unresolved"] as const;
/** The most rows each of `commandsRun`, `claims`, `risks` and `red` holds. */
export const MAX_AUDIT_ROWS = 10;

export interface AuditCommand {
  command: string;
  result: (typeof AUDIT_COMMAND_RESULTS)[number];
  /** One line of the command's output. */
  output: string;
}

/** A test file the pull request adds, shown failing without the change: the recorded command that failed. */
export interface AuditRedRow {
  testFile: string;
  command: string;
  output: string;
}

export interface AuditClaim {
  claim: string;
  verdict: (typeof CLAIM_VERDICTS)[number];
  /** A `file:line` or a recorded command; empty when the row gives none (flagged). */
  evidence: string;
}

export interface AuditRisk {
  risk: string;
  /** A command in the review's command record. A `file:line` read is not a probe; a risk with no recorded probe is a
   * `couldNotRun` row naming the barrier. Empty or unrecorded is flagged. */
  probe: string;
  outcome: string;
}

export interface AuditDefect {
  defect: string;
  status: (typeof AUDIT_DEFECT_STATUSES)[number];
  detail: string;
}

export interface AuditCouldNotRun {
  command: string;
  error: string;
}

export interface ReviewAudit {
  commandsRun: AuditCommand[];
  red: AuditRedRow[];
  claims: AuditClaim[];
  risks: AuditRisk[];
  defects: AuditDefect[];
  couldNotRun: AuditCouldNotRun[];
}

export const AUDIT_FLAG_KINDS = [
  "missing",
  "unrecordedCommand",
  "commandsUnchecked",
  "emptyTable",
  "refutedClaim",
  "unresolvedDefect",
  "couldNotRun",
  "rowWithoutEvidence",
  "noRedEvidence",
] as const;
export type AuditFlagKind = (typeof AUDIT_FLAG_KINDS)[number];

/** One flag the coordinator raised over an audit: its kind (the gate counts by kind) and its "Check before merging" line. */
export interface AuditFlag {
  kind: AuditFlagKind;
  line: string;
}

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isOneOf = <T extends string>(
  list: readonly T[],
  value: unknown,
): value is T => list.includes(value as T);

// Each list: its rows' text members (a string, possibly empty where the coordinator flags the gap) and enum members.
const LISTS: Record<
  keyof ReviewAudit,
  {
    text: readonly string[];
    required: readonly string[];
    enums: Record<string, readonly string[]>;
    bounded: boolean;
  }
> = {
  commandsRun: {
    text: ["command", "output"],
    required: ["command"],
    enums: { result: AUDIT_COMMAND_RESULTS },
    bounded: true,
  },
  red: {
    text: ["testFile", "command", "output"],
    required: ["testFile", "command"],
    enums: {},
    bounded: true,
  },
  claims: {
    text: ["claim", "evidence"],
    required: ["claim"],
    enums: { verdict: CLAIM_VERDICTS },
    bounded: true,
  },
  risks: {
    text: ["risk", "probe", "outcome"],
    required: ["risk"],
    enums: {},
    bounded: true,
  },
  defects: {
    text: ["defect", "detail"],
    required: ["defect", "detail"],
    enums: { status: AUDIT_DEFECT_STATUSES },
    bounded: false,
  },
  couldNotRun: {
    text: ["command", "error"],
    required: ["command", "error"],
    enums: {},
    bounded: false,
  },
};

function rowError(
  name: keyof ReviewAudit,
  row: unknown,
  index: number,
): string | undefined {
  const at = `review audit ${name}[${index}]`;
  if (!isRecord(row)) return `${at} must be an object`;
  const spec = LISTS[name];
  for (const key of spec.text) {
    if (typeof row[key] !== "string") return `${at} ${key} must be a string`;
    if (spec.required.includes(key) && !isText(row[key]))
      return `${at} ${key} must be a non-empty string`;
  }
  for (const [key, values] of Object.entries(spec.enums))
    if (!isOneOf(values, row[key]))
      return `${at} ${key} must be one of ${values.join(", ")}`;
  return undefined;
}

/** The error text for a `reviewed` result's `audit`, or undefined when it fits or is absent (a result saved before the
 * audit existed, or one the model was asked to repair, reads as none; the gaps are flagged, not rejected). */
export function auditError(value: Record<string, unknown>): string | undefined {
  const audit = value.audit;
  if (audit === undefined || audit === null) return undefined;
  if (!isRecord(audit)) return "review audit must be an object";
  for (const name of Object.keys(LISTS) as (keyof ReviewAudit)[]) {
    const list = audit[name];
    if (!Array.isArray(list)) return `review audit ${name} must be an array`;
    if (LISTS[name].bounded && list.length > MAX_AUDIT_ROWS)
      return `review audit ${name} holds at most ${MAX_AUDIT_ROWS} rows, got ${list.length}`;
    for (const [index, row] of list.entries()) {
      const error = rowError(name, row, index);
      if (error) return error;
    }
  }
  return undefined;
}

/** The validated audit of a result, or undefined when it has none. Throws the shape error for a malformed one. */
export function readAudit(
  value: Record<string, unknown>,
): ReviewAudit | undefined {
  const error = auditError(value);
  if (error) throw new Error(error);
  const { audit } = value;
  if (!isRecord(audit)) return undefined;
  const rows = (name: keyof ReviewAudit): Raw[] =>
    (audit[name] as unknown[]).filter(isRecord);
  const str = (row: Raw, key: string) => String(row[key]);
  return {
    commandsRun: rows("commandsRun").flatMap((row) =>
      isOneOf(AUDIT_COMMAND_RESULTS, row.result)
        ? [
            {
              command: str(row, "command"),
              result: row.result,
              output: str(row, "output"),
            },
          ]
        : [],
    ),
    red: rows("red").map((row) => ({
      testFile: str(row, "testFile"),
      command: str(row, "command"),
      output: str(row, "output"),
    })),
    claims: rows("claims").flatMap((row) =>
      isOneOf(CLAIM_VERDICTS, row.verdict)
        ? [
            {
              claim: str(row, "claim"),
              verdict: row.verdict,
              evidence: str(row, "evidence"),
            },
          ]
        : [],
    ),
    risks: rows("risks").map((row) => ({
      risk: str(row, "risk"),
      probe: str(row, "probe"),
      outcome: str(row, "outcome"),
    })),
    defects: rows("defects").flatMap((row) =>
      isOneOf(AUDIT_DEFECT_STATUSES, row.status)
        ? [
            {
              defect: str(row, "defect"),
              status: row.status,
              detail: str(row, "detail"),
            },
          ]
        : [],
    ),
    couldNotRun: rows("couldNotRun").map((row) => ({
      command: str(row, "command"),
      error: str(row, "error"),
    })),
  };
}

const squash = (text: string) => text.trim().replace(/\s+/gu, " ");

// A command as the record compares it: whitespace collapsed and any leading `cd <dir> &&` removed (a model may name a
// command without its `cd` prefix, and the record keeps it).
const normalized = (command: string) => {
  let text = squash(command);
  for (;;) {
    const next = text.replace(/^cd\s+\S+\s*&&\s*/u, "");
    if (next === text) return text;
    text = next;
  }
};

/** Whether two command texts are the same command by the audit's rule (whitespace collapsed, leading `cd <dir> &&` removed). */
export const sameCommand = (a: string, b: string) =>
  normalized(a) === normalized(b);

const isWordPrefix = (prefix: string, text: string) =>
  text === prefix || text.startsWith(`${prefix} `);

const REDIRECTION = /\s+(?:\d*>>?&?\s*\S+|\d*<\s*\S+)$/u;
const withoutRedirections = (text: string) => {
  let current = text;
  for (;;) {
    const next = current.replace(REDIRECTION, "");
    if (next === current) return current;
    current = next;
  }
};

interface Segment {
  text: string;
  /** What follows it on the line: `|`, `;`, `&&`, `||`, or "" for the last segment. */
  next: string;
}

// Whether a text closes every quote it opens (single or double; a backslash is not parsed).
const quotesBalanced = (text: string) => {
  let open: string | undefined;
  for (const character of text)
    if (open === undefined && (character === "'" || character === '"'))
      open = character;
    else if (character === open) open = undefined;
  return open === undefined;
};

// A recorded line split into its commands on `;`, `&&`, `||` and `|` outside quotes (no fuller shell parsing), each
// without its trailing redirections (`2>&1`, `>/dev/null`).
const segmentsOf = (command: string): Segment[] => {
  const line = normalized(command);
  const segments: Segment[] = [];
  let open: string | undefined;
  let start = 0;
  const push = (end: number, next: string) =>
    segments.push({
      text: withoutRedirections(squash(line.slice(start, end))),
      next,
    });
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (open !== undefined) {
      if (character === open) open = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      open = character;
      continue;
    }
    const pair = line.slice(index, index + 2);
    const separator =
      pair === "&&" || pair === "||"
        ? pair
        : character === ";" || character === "|"
          ? character
          : undefined;
    if (separator === undefined) continue;
    push(index, separator);
    index += separator.length - 1;
    start = index + 1;
  }
  push(line.length, "");
  return segments.filter(({ text }) => text.length > 0);
};

// A recorded line's exit code is its last command's, so any other segment can fail without the line failing, and a
// line failing says nothing of which segment failed (`A && true && false` fails without A having). Only the last
// segment's own exit is the line's.
const exitSpeaksFor = (segment: Segment) => segment.next === "";

interface RecordedMatch {
  entry: ModelCommand;
  /** Whether the entry's exit code is this command's own. */
  exitIsOwn: boolean;
}

// The recorded commands a claimed command names: the whole recorded line, or a whole segment of it, equal to the claim
// after whitespace and redirections; else a prefix of whole words of the recorded line (a claim may leave off trailing
// arguments). A recorded command is cut at 1000 characters, so only a cut one may be a prefix of the claim; a short
// recorded command (`git`) never vouches for a longer claim, and part of a segment never matches.
const recordedAs = (
  command: string,
  commands: readonly ModelCommand[],
): RecordedMatch[] => {
  if (!quotesBalanced(command)) return [];
  const wanted = withoutRedirections(normalized(command));
  const equal = commands.flatMap((entry) => {
    const segments = segmentsOf(entry.command);
    if (normalized(entry.command) === normalized(command))
      return [{ entry, exitIsOwn: true }];
    const hit = segments.find(({ text }) => text === wanted);
    return hit ? [{ entry, exitIsOwn: exitSpeaksFor(hit) }] : [];
  });
  if (equal.length > 0) return equal;
  return commands.flatMap((entry) => {
    const ran = normalized(entry.command);
    return isWordPrefix(wanted, ran) ||
      (entry.commandTruncated === true && isWordPrefix(ran, wanted))
      ? [{ entry, exitIsOwn: segmentsOf(entry.command).length <= 1 }]
      : [];
  });
};

const failed = (entry: ModelCommand) =>
  entry.error === true ||
  (entry.exitCode !== undefined && entry.exitCode !== 0);

// Whether a recorded run of the command failed, by the exit code that speaks for it.
const failedRun = (command: string, commands: readonly ModelCommand[]) =>
  recordedAs(command, commands).some(
    ({ entry, exitIsOwn }) => exitIsOwn && failed(entry),
  );

const FILE_LINE = /[\w./@-]+\.[\w]+:\d+/u;
const hasFileLine = (text: string) => FILE_LINE.test(text);

const covers = (named: string, file: string) =>
  named === file || named.endsWith(`/${file}`) || file.endsWith(`/${named}`);

const basename = (file: string) => file.split("/").at(-1) ?? file;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Whether `text` names the file: its full repo-relative path, or its basename as a whole token (after the start, `/`,
// whitespace or a quote), the basename only when no other added file shares it. `a.test.ts` is not in `data.test.ts`.
const namesFile = (
  text: string,
  file: string,
  files: readonly string[],
): boolean => {
  const token = (name: string, before: string) =>
    new RegExp(`(?:^|${before})${escaped(name)}(?![\\w.-])`, "u").test(text);
  if (token(file, `[\\s'"]|\\./`)) return true;
  const shared = files.filter((other) => basename(other) === basename(file));
  return shared.length === 1 && token(basename(file), `[\\s'"/]`);
};

/** What the audit lacks for the pull request's added test files: the audit itself, then each file with neither a `red`
 * row nor a `couldNotRun` row. A `red` row covers a file when it is for that file and its command names it; a
 * `couldNotRun` row covers the files its command or error names, and, when the command record is given, only when its
 * command is a recorded run that failed (a plan or a command never tried clears nothing). A test file in `moved` (a
 * rename with unchanged assertions, see `movedTestFiles`) needs neither row. This is what the model is asked to
 * repair. Empty when the audit has what is needed. */
export function auditGaps(
  audit: ReviewAudit | undefined,
  diffTestFiles: readonly string[] | undefined,
  commands?: readonly ModelCommand[],
  moved: readonly string[] = [],
): string[] {
  if (!audit) return ["the `audit` member is missing"];
  const files = diffTestFiles ?? [];
  return files
    .filter(
      (file) =>
        !moved.includes(file) &&
        !audit.red.some(
          (row) =>
            covers(row.testFile, file) && namesFile(row.command, file, files),
        ) &&
        !audit.couldNotRun.some(
          (row) =>
            namesFile(`${row.command} ${row.error}`, file, files) &&
            (!commands || failedRun(row.command, commands)),
        ),
    )
    .map(
      (file) =>
        `the audit has neither a \`red\` row nor a \`couldNotRun\` row for the added test file ${file}`,
    );
}

/** The `audit` member of a raw result, read leniently for the repair check (a malformed one is the shape check's). */
export function auditOfOutput(output: unknown): ReviewAudit | undefined {
  if (!isRecord(output) || auditError(output)) return undefined;
  return readAudit(output);
}

/** The text sent back to the model, in the same session, when its result lacks the audit or its evidence; undefined
 * when nothing is missing. Only a `reviewed` result is asked. */
export function auditRepairPrompt(
  output: unknown,
  diffTestFiles: readonly string[] | undefined,
  moved: readonly string[] = [],
): string | undefined {
  if (!isRecord(output) || output.result !== "reviewed") return undefined;
  if (output.audit !== undefined && output.audit !== null && auditError(output))
    return undefined;
  const gaps = auditGaps(
    auditOfOutput(output),
    diffTestFiles,
    undefined,
    moved,
  );
  if (gaps.length === 0) return undefined;
  return `Your review result is missing audit evidence: ${gaps.join("; ")}. Give exactly one corrected result as your final output, in its \`report\` member, that keeps the same result and adds what is missing: the \`audit\` object (commandsRun, red, claims, risks, defects, couldNotRun) with, for each added test file, a \`red\` row (the recorded command that showed the test fail without the change) or a \`couldNotRun\` row with the exact error. Run the command if you have not. Do not repeat the task.`;
}

/** The context the flags are raised against. */
export interface AuditEvidence {
  /** The review session's commands; absent when the record is unavailable. */
  commands?: readonly ModelCommand[];
  /** The pull request's added test files; absent when the diff could not be listed. */
  diffTestFiles?: readonly string[];
  /** The added test files that are moves (renames with unchanged assertions): they need no `red` or `couldNotRun` row. */
  movedTestFiles?: readonly string[];
  /** The pull request body; claims are expected when it has text. */
  pullRequestBody?: string;
}

const flag = (kind: AuditFlagKind, line: string): AuditFlag => ({
  kind,
  line: `- ${line}`,
});

const oneLine = (text: string) => squash(text);

/** The flags over a review's audit, in the order the review comment lists them. Flag-only: none holds the pull
 * request. */
export function auditFlags(
  audit: ReviewAudit | undefined,
  {
    commands,
    diffTestFiles,
    movedTestFiles,
    pullRequestBody,
  }: AuditEvidence = {},
): AuditFlag[] {
  if (!audit)
    return [flag("missing", "Flagged: the review returned no audit.")];
  const flags: AuditFlag[] = [];
  const claimed = [...audit.commandsRun, ...audit.red];
  if (claimed.length > 0 && !commands)
    flags.push(
      flag(
        "commandsUnchecked",
        "Not checked: the review session's command record is unavailable, so the audit's commands were not cross-checked.",
      ),
    );
  else
    for (const { command } of claimed)
      if (commands && recordedAs(command, commands).length === 0)
        flags.push(
          flag(
            "unrecordedCommand",
            `Flagged: the audit names a command absent from the session's command record: \`${oneLine(command)}\`.`,
          ),
        );
  if (commands)
    for (const row of audit.red) {
      const recorded = recordedAs(row.command, commands);
      if (
        recorded.length > 0 &&
        !recorded.some(({ entry, exitIsOwn }) => exitIsOwn && failed(entry))
      )
        flags.push(
          flag(
            "noRedEvidence",
            `Flagged: the audit's red row for ${oneLine(row.testFile)} names a command that did not fail in the session's command record (or whose failure a pipe or semicolon would hide): \`${oneLine(row.command)}\`.`,
          ),
        );
    }
  // Doubts recorded as couldNotRun rows with barriers stand in for risks that could not be probed.
  if (
    audit.risks.length === 0 &&
    !audit.couldNotRun.some((row) => row.error.trim())
  )
    flags.push(
      flag("emptyTable", "Flagged: the audit's risks table is empty."),
    );
  if (audit.claims.length === 0 && (pullRequestBody ?? "").trim())
    flags.push(
      flag(
        "emptyTable",
        "Flagged: the audit's claims table is empty although the pull request body has text.",
      ),
    );
  for (const row of audit.claims) {
    if (row.verdict === "refuted")
      flags.push(
        flag(
          "refutedClaim",
          `Flagged: refuted claim in the pull request body: ${oneLine(row.claim)}${row.evidence.trim() ? ` (${oneLine(row.evidence)})` : ""}.`,
        ),
      );
    if (!row.evidence.trim())
      flags.push(
        flag(
          "rowWithoutEvidence",
          `Flagged: audit claim without evidence (a file:line or a recorded command): ${oneLine(row.claim)}.`,
        ),
      );
  }
  for (const row of audit.risks) {
    if (!row.probe.trim())
      flags.push(
        flag(
          "rowWithoutEvidence",
          `Flagged: audit risk without a probe (a recorded command): ${oneLine(row.risk)}.`,
        ),
      );
    else if (commands && recordedAs(row.probe, commands).length === 0)
      flags.push(
        flag(
          "rowWithoutEvidence",
          `Flagged: audit risk whose probe is not a recorded command (a file:line read is not a probe; a risk with no recorded probe is a couldNotRun row naming its barrier): ${oneLine(row.risk)}: \`${oneLine(row.probe)}\`.`,
        ),
      );
    if (!hasFileLine(`${row.risk} ${row.probe}`))
      flags.push(
        flag(
          "rowWithoutEvidence",
          `Flagged: audit risk names no file:line in the diff: ${oneLine(row.risk)}.`,
        ),
      );
  }
  for (const line of unsettledBodyLines(pullRequestBody, [
    ...audit.risks
      .filter(
        (row) =>
          row.probe.trim() &&
          (!commands || recordedAs(row.probe, commands).length > 0),
      )
      .map((row) => `${row.risk} ${row.outcome}`),
    ...audit.couldNotRun
      .filter((row) => row.error.trim())
      .map((row) => `${row.command} ${row.error}`),
  ]))
    flags.push(
      flag(
        "rowWithoutEvidence",
        `Flagged: the pull request body marks this line as not verified, and the audit has neither a risk with a recorded probe nor a couldNotRun row with a barrier for it: ${oneLine(line)}.`,
      ),
    );
  for (const row of audit.defects)
    if (row.status === "unresolved")
      flags.push(
        flag(
          "unresolvedDefect",
          `Flagged: unresolved defect in the audit: ${oneLine(row.defect)}: ${oneLine(row.detail)}.`,
        ),
      );
  for (const row of audit.couldNotRun)
    flags.push(
      flag(
        "couldNotRun",
        `Flagged: the review could not run \`${oneLine(row.command)}\`${commands && !failedRun(row.command, commands) ? " (the command record shows no failed run of it, so it clears no test file)" : ""}: ${oneLine(row.error)}`,
      ),
    );
  for (const gap of auditGaps(audit, diffTestFiles, commands, movedTestFiles))
    flags.push(flag("noRedEvidence", `Flagged: ${gap}.`));
  return flags;
}

/** How many flags of `kind` there are. */
export const countFlags = (
  flags: readonly AuditFlag[] | undefined,
  kind: AuditFlagKind,
) => (flags ?? []).filter((item) => item.kind === kind).length;
