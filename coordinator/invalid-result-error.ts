// A model phase whose `<factory-result>` block was present but unusable, and still was after the one resume.
//
// It is the runner's distinct outcome for an `invalid` result (a `missing` one stays a plain failure), so the engine
// can end a phase it maps and still treats any other phase as a failure through the ordinary error path. It carries
// what the coordinator itself verified: the phase, what each turn's read found (`turns`, the last one being the
// phase's final turn) and, from git, the head the phase left (only when it moved) and the commits it made. Nothing
// is taken from the damaged text: no summary, choices or head ever comes from `blocks`.
// One model turn's read.
export interface InvalidResultTurn {
  kind: string;
  error: string;
  blocks: string[];
  evidence?: { path?: string; absolutePath?: string };
}

export class InvalidResultError extends Error {
  declare phase: string;
  declare turns: InvalidResultTurn[];
  declare head: string | undefined;
  declare commits: unknown;

  // `turns`: one `{ kind, error, blocks, evidence }` per model turn, in order. `evidence` is the turn's
  // `{ path, absolutePath }` evidence record, when one was captured.
  constructor({
    phase,
    turns,
    head,
    commits,
    message,
  }: {
    phase: string;
    turns: InvalidResultTurn[];
    head?: string;
    commits: unknown;
    message: string;
  }) {
    super(message);
    this.name = "InvalidResultError";
    this.phase = phase;
    this.turns = turns;
    this.head = head;
    this.commits = commits;
  }

  get #final(): InvalidResultTurn {
    return this.turns.at(-1)!;
  }

  // The final turn's read: always `invalid` for this error.
  get kind(): string {
    return this.#final.kind;
  }

  // The exact parse or validation error text of the final turn.
  get resultError(): string {
    return this.#final.error;
  }

  // The raw text of every block in the final turn.
  get blocks(): string[] {
    return this.#final.blocks;
  }
}
