// What a move proof reports: one finding per difference or tolerated addition.
import type { Token } from "./test-inventory-lexer.ts";

export type Finding = {
  label: string;
  /** A tolerated finding is listed and does not fail the proof. */
  fails: boolean;
  /** Listed for review, never a gate: a type-strip runtime difference or erasure. */
  advisory?: boolean;
  detail?: string;
  removed: Token[];
  added: Token[];
};
