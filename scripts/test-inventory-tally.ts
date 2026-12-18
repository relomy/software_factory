// The counts and text of the compared blocks of one proof.
import type { MoveComparison } from "./test-inventory-move.ts";
import {
  describePair,
  summarize,
  type MoveProof,
} from "./test-inventory-move-report.ts";
import type { ParsedSource } from "./test-inventory-source.ts";

export class Tally {
  blocks: string[] = [];
  failures = 0;
  tolerated = 0;
  advisory = 0;
  advisoryKinds = new Map<string, number>();
  unaligned = 0;
  stripErrors = new Set<string>();

  private readonly summaryOnly: boolean;

  /** `summary` leaves the source lines of tolerated findings out of each block. */
  constructor(summary = false) {
    this.summaryOnly = summary;
  }

  /** Lists each strip error given; true when there was one. */
  stripError(...messages: (string | undefined)[]): boolean {
    const errors = messages.filter((message) => message !== undefined);
    for (const error of errors) this.stripErrors.add(error);
    return errors.length > 0;
  }

  add(
    title: string,
    result: MoveComparison,
    baseParsed: ParsedSource[],
    headParsed: ParsedSource[],
  ): void {
    const failures = result.findings.filter((f) => f.fails).length;
    const advisory = result.findings.filter((f) => f.advisory).length;
    for (const finding of result.findings) {
      if (!finding.advisory) continue;
      this.advisoryKinds.set(
        finding.label,
        (this.advisoryKinds.get(finding.label) ?? 0) + 1,
      );
    }
    this.failures += failures;
    this.advisory += advisory;
    this.tolerated += result.findings.length - failures - advisory;
    if (result.unaligned) this.unaligned += 1;
    this.blocks.push(
      describePair(title, result, baseParsed, headParsed, this.summaryOnly),
    );
  }

  summary(problems: string[], pairs: number): MoveProof {
    return summarize({
      blocks: this.blocks,
      problems,
      failures: this.failures,
      tolerated: this.tolerated,
      advisory: this.advisory,
      advisoryKinds: this.advisoryKinds,
      stripErrors: [...this.stripErrors],
      pairs,
      unaligned: this.unaligned,
    });
  }
}
