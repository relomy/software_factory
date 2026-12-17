// The two facts a review replay adds to its run record and run summary: `replay: true`, and the `--head` it was given.
// A normal run has neither, so the spread adds nothing.

export interface ReplayFacts {
  replay?: true;
  replayHead?: string;
}

export const replayFacts = (
  replay: unknown,
  replayHead: string | null | undefined,
): ReplayFacts =>
  replay === true
    ? { replay: true, ...(replayHead ? { replayHead } : {}) }
    : {};
