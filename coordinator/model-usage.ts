// Token usage in a model session: what the model read and wrote, tallied from the usage numbers its native session
// record carries (#1084). `model-commands.ts` reads the session and feeds the tally; `run-record.ts` sums phases.

/** What a model read and wrote in a session. `input` is the prompt not served from cache; `peakContext` is the largest
 * single-turn prompt (input, cache read and cache write) of the main session. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  peakContext: number;
}

/** The additive part of the usage. */
export type Counts = Omit<TokenUsage, "peakContext">;

export const TOKEN_FIELDS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "peakContext",
] as const;

const COUNT_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** The usages added up; `peakContext` is the largest of theirs. */
export function sumUsage(usages: TokenUsage[]): TokenUsage {
  const sum = (field: (typeof COUNT_FIELDS)[number]) =>
    usages.reduce((all, usage) => all + usage[field], 0);
  return {
    input: sum("input"),
    output: sum("output"),
    cacheRead: sum("cacheRead"),
    cacheWrite: sum("cacheWrite"),
    peakContext: Math.max(...usages.map((usage) => usage.peakContext)),
  };
}

const tokens = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

// A usage block as numbers, or undefined when a field it must carry is not a count.
function claudeCounts(block: unknown): Counts | undefined {
  const usage = (block ?? {}) as Record<string, unknown>;
  const input = tokens(usage.input_tokens);
  const output = tokens(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const read = usage.cache_read_input_tokens;
  const write = usage.cache_creation_input_tokens;
  const cacheRead = read === undefined ? 0 : tokens(read);
  const cacheWrite = write === undefined ? 0 : tokens(write);
  if (cacheRead === undefined || cacheWrite === undefined) return undefined;
  return { input, output, cacheRead, cacheWrite };
}

const promptOf = (counts: Counts) =>
  counts.input + counts.cacheRead + counts.cacheWrite;

/** The usage of one session read: a Claude message counts once by its ID however many records or files repeat it; a
 * Codex rollout's cumulative total is read at its largest, so a repeated event adds nothing. Shared by a session's
 * readers, so a resumed session and its subagent transcripts do not count a message twice. A number it cannot trust
 * (a message with no ID, a Codex rollout with no per-turn prompt size) makes the whole session report no usage. */
export function usageTally() {
  const claude = new Map<string, { counts: Counts; main: boolean }>();
  let untrusted = false;
  let codexTotal:
    | { total: number; input: number; output: number; cacheRead: number }
    | undefined;
  let codexPeak: number | undefined;
  return {
    /** One Claude assistant message's usage; `main` is false for a subagent transcript, which has its own context. */
    claude(id: unknown, block: unknown, main: boolean) {
      const counts = claudeCounts(block);
      if (!counts) return;
      if (typeof id !== "string") {
        untrusted = true;
        return;
      }
      const seen = claude.get(id);
      claude.set(id, {
        main: main || (seen?.main ?? false),
        counts: seen
          ? {
              input: Math.max(seen.counts.input, counts.input),
              output: Math.max(seen.counts.output, counts.output),
              cacheRead: Math.max(seen.counts.cacheRead, counts.cacheRead),
              cacheWrite: Math.max(seen.counts.cacheWrite, counts.cacheWrite),
            }
          : counts,
      });
    },
    codex(info: { total_token_usage?: unknown; last_token_usage?: unknown }) {
      const total = (info.total_token_usage ?? {}) as Record<string, unknown>;
      const last = (info.last_token_usage ?? {}) as Record<string, unknown>;
      const input = tokens(total.input_tokens);
      const output = tokens(total.output_tokens);
      if (input === undefined || output === undefined) return;
      const cached = Math.min(tokens(total.cached_input_tokens) ?? 0, input);
      if (!codexTotal || input + output >= codexTotal.total)
        codexTotal = {
          total: input + output,
          input: input - cached,
          output,
          cacheRead: cached,
        };
      const prompt = tokens(last.input_tokens);
      if (prompt !== undefined) codexPeak = Math.max(codexPeak ?? 0, prompt);
    },
    result(): TokenUsage | undefined {
      if (untrusted) return undefined;
      if (claude.size) {
        const messages = [...claude.values()];
        const mainPrompts = messages
          .filter(({ main }) => main)
          .map(({ counts }) => promptOf(counts));
        // No main-session message: the peak is unknown, and a subagent's context is not the run's.
        if (!mainPrompts.length) return undefined;
        const totals = sumUsage(
          messages.map(
            ({ counts: { input, output, cacheRead, cacheWrite } }) => ({
              input,
              output,
              cacheRead,
              cacheWrite,
              peakContext: 0,
            }),
          ),
        );
        return { ...totals, peakContext: Math.max(...mainPrompts) };
      }
      if (!codexTotal || codexPeak === undefined) return undefined;
      return {
        input: codexTotal.input,
        output: codexTotal.output,
        cacheRead: codexTotal.cacheRead,
        cacheWrite: 0,
        peakContext: codexPeak,
      };
    },
  };
}
